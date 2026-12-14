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
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Spinner } from "../ui/spinner.tsx";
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

        <DialogPanel className="space-y-4">
          <div className="space-y-1.5">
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
              <AlertTriangle />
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
            <div className="space-y-1.5">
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
            <div className="space-y-1.5">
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
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button
            type="button"
            data-testid="add-project-submit-btn"
            disabled={busy || !pathInput.trim()}
            loading={busy}
            onClick={() => void handleAdd(pathInput)}
          >
            添加当前目录
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type ProjectSettingsSection = "automation" | "checks" | "worktree" | "general";

const PROJECT_SECTION_CARD = "min-w-0 space-y-3.5 rounded-xl border bg-background p-4";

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
      title: "当前项目",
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
        <Plus className="size-3.5" />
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
      <span>加载项目配置...</span>
    </div>
  ) : !project ? (
    <div className="space-y-4 py-2">
      <Alert variant="warning">
        <AlertTriangle />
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
          <Folder className="size-3" />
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
          <Button type="button" variant="ghost" onClick={() => setSettingsOpen(false)}>
            取消
          </Button>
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
        <div className="space-y-3 text-xs" data-testid="project-pane-automation">
          <section className={PROJECT_SECTION_CARD}>
            <h4 className="font-semibold text-foreground">L1 后台异步闭环</h4>
            <label className="flex cursor-pointer items-center gap-2.5">
              <Checkbox checked={autoCheck} onCheckedChange={(v) => setAutoCheck(Boolean(v))} />
              <span className="text-foreground/90">主程产码后自动运行项目 Checks</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2.5">
              <Checkbox checked={autoHeal} onCheckedChange={(v) => setAutoHeal(Boolean(v))} />
              <span className="text-foreground/90">Checks 失败时自动修复（上限 2 轮，第 2 轮新会话破局）</span>
            </label>
          </section>
          <p className="px-1 text-[11px] text-muted-foreground">
            本机 CLI 探测与全局默认语言已归入左下角「全局设置」；对话、手动代码审查与交付总结均按执行时所选模型运行。
          </p>
        </div>
      )}

      {section === "checks" && (
        <div className="space-y-3 text-xs" data-testid="project-pane-checks">
          <section className={PROJECT_SECTION_CARD}>
            {checks.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-5 text-center text-muted-foreground">
                尚未配置检查命令，点击右上角「添加命令」添加如 <code>bun run typecheck</code> 或 <code>bun test</code>。
              </div>
            ) : (
              <div className="space-y-3">
                {checks.map((c, idx) => (
                  <div key={c.id} className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-2.5">
                    <div className="flex items-center gap-2">
                      <Input
                        size="sm"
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
                        title="删除"
                        onClick={() => setChecks((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Checkbox
                          checked={c.runOnAutoCheck !== false}
                          onCheckedChange={(v) =>
                            setChecks((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, runOnAutoCheck: Boolean(v) } : item)),
                            )
                          }
                        />
                        <span>产码后自动运行</span>
                      </label>
                      <Input
                        size="sm"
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
          </section>
        </div>
      )}

      {section === "worktree" && (
        <div className="space-y-3 text-xs" data-testid="project-pane-worktree">
          <section className={PROJECT_SECTION_CARD}>
            <div className="space-y-1.5">
              <Label htmlFor="wt-setup" className="text-xs text-muted-foreground">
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
            <div className="space-y-1.5">
              <Label htmlFor="wt-preview" className="text-xs text-muted-foreground">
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
            <div className="max-w-xs space-y-1.5">
              <Label htmlFor="wt-idle" className="text-xs text-muted-foreground">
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
          </section>
        </div>
      )}

      {section === "general" && (
        <div className="space-y-3 text-xs" data-testid="project-pane-general">
          <section className={PROJECT_SECTION_CARD}>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="proj-privacy" className="text-xs text-muted-foreground">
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
              <div className="space-y-1.5">
                <Label htmlFor="proj-lang" className="text-xs text-muted-foreground">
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
              <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 font-mono text-[11px] text-muted-foreground">
                项目目录：{projectData.root}
              </div>
            )}
          </section>
        </div>
      )}
    </SettingsDialogLayout>
  );
}
