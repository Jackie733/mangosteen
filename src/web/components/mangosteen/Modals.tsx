import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Folder,
  GitBranch,
  Plug,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import {
  type OutputLanguage,
  type PrivacyMode,
  type ProjectCheckCommand,
} from "../../../core/types.ts";
import { api, type BrowseDirResponse } from "../../api.ts";
import { getDesktopInfo, isDesktopApp, isDesktopLocalHub, pickDesktopDirectory } from "../../lib/desktopBridge.ts";
import { resolveSafeDialogFinalFocus } from "../../lib/focusTrap.ts";
import { isMultiNodeHub, LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import { queryClient, qk, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { useUiStore, type ProjectSettingsSection } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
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
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Switch } from "../ui/switch.tsx";
import { McpSettingsSection } from "./McpSettingsSection.tsx";
import { ProjectDirectoryBrowser } from "./ProjectDirectoryBrowser.tsx";
import {
  SettingsDialogLayout,
  type SettingsNavGroup,
} from "./SettingsDialogLayout.tsx";

export function AddProjectModal() {
  const open = useUiStore((s) => s.addProjectOpen);
  const initialNodeId = useUiStore((s) => s.addProjectNodeId);
  const setOpen = useUiStore((s) => s.setAddProjectOpen);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery(open);
  const multiNode = isMultiNodeHub(hub);
  const onlineNodes = (hub?.nodes ?? []).filter((n) => n.online);

  const [targetNodeId, setTargetNodeId] = useState<string>(LOCAL_NODE_ID);
  const [loadedNodeId, setLoadedNodeId] = useState<string | null>(null);
  const [dirData, setDirData] = useState<BrowseDirResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("local");
  const [loadingDir, setLoadingDir] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [desktopLocalHub, setDesktopLocalHub] = useState(false);
  const browseSeqRef = useRef(0);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  if (open && !prevOpenRef.current) {
    previousFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  prevOpenRef.current = open;

  useEffect(() => {
    if (!open || !isDesktopApp()) {
      setDesktopLocalHub(false);
      return;
    }
    let cancelled = false;
    void getDesktopInfo().then((info) => {
      if (!cancelled) {
        setDesktopLocalHub(isDesktopLocalHub(info));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const browse = async (targetPath?: string, nodeIdOverride?: string) => {
    const effectiveNode = nodeIdOverride ?? targetNodeId;
    const seq = ++browseSeqRef.current;
    setLoadingDir(true);
    setBrowseError(null);
    try {
      const res = await api.browseFs(targetPath, effectiveNode);
      if (seq !== browseSeqRef.current) return;
      setDirData(res);
      setLoadedNodeId(effectiveNode);
      setPathInput(res.currentPath ?? "");
    } catch (err) {
      if (seq !== browseSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "浏览目录失败";
      setBrowseError(msg);
      showToast(msg, "error");
    } finally {
      if (seq === browseSeqRef.current) {
        setLoadingDir(false);
      }
    }
  };

  useEffect(() => {
    if (open) {
      const nextNode = initialNodeId || LOCAL_NODE_ID;
      setTargetNodeId(nextNode);
      setLoadedNodeId(null);
      setDirData(null);
      setPathInput("");
      setNameInput("");
      setPrivacyMode("local");
      setBrowseError(null);
      void browse(undefined, nextNode);
    }
  }, [open, initialNodeId]);

  const canSubmitForNode = loadedNodeId === targetNodeId && !loadingDir && !busy && Boolean(pathInput.trim());

  const handleAdd = async (targetPath: string) => {
    const cleanRoot = targetPath.trim();
    if (!cleanRoot || busy || loadingDir || loadedNodeId !== targetNodeId) return;
    setBusy(true);
    try {
      const res = await api.addHubProject({
        root: cleanRoot,
        name: nameInput.trim() || undefined,
        initPrivacy: privacyMode,
        ...(targetNodeId !== LOCAL_NODE_ID ? { nodeId: targetNodeId } : {}),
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
      <DialogPopup
        className="max-w-xl"
        data-testid="add-project-modal"
        finalFocus={() => resolveSafeDialogFinalFocus(previousFocusRef.current)}
      >
        <DialogHeader>
          <DialogTitle>{targetNodeId !== LOCAL_NODE_ID ? "添加远端项目" : "添加本地项目"}</DialogTitle>
        </DialogHeader>

        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            void handleAdd(pathInput);
          }}
        >
          <DialogPanel className="flex flex-col gap-3">
            {multiNode && onlineNodes.length > 0 && (
              <div className="flex items-center gap-2">
                <Label htmlFor="add-project-node" className="shrink-0 text-xs text-muted-foreground">
                  目标设备
                </Label>
                <SimpleSelect
                  id="add-project-node"
                  data-testid="add-project-node-select"
                  value={targetNodeId}
                  disabled={busy || loadingDir}
                  options={onlineNodes.map((n) => ({
                    value: n.id,
                    label: n.isLocal ? `${n.name}（本机）` : n.name,
                  }))}
                  onValueChange={(nextNode) => {
                    if (!nextNode || nextNode === targetNodeId) return;
                    setTargetNodeId(nextNode);
                    setLoadedNodeId(null);
                    setDirData(null);
                    setPathInput("");
                    setBrowseError(null);
                    void browse(undefined, nextNode);
                  }}
                />
              </div>
            )}
            {dirData?.roots && dirData.roots.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="browse-drive-roots">
                <span className="text-[11px] text-muted-foreground">驱动器：</span>
                {dirData.roots.map((drive) => (
                  <Button
                    key={drive}
                    type="button"
                    size="xs"
                    variant={dirData.currentPath.toUpperCase().startsWith(drive.toUpperCase()) ? "secondary" : "outline"}
                    className="font-mono text-[11px]"
                    disabled={loadingDir || busy}
                    onClick={() => void browse(drive)}
                  >
                    {drive}
                  </Button>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              {dirData?.parentPath && (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label="上级目录"
                  title="上级目录"
                  disabled={loadingDir || busy}
                  onClick={() => void browse(dirData.parentPath!)}
                >
                  <ArrowUp aria-hidden="true" className="size-3.5" />
                </Button>
              )}
              <Input
                id="add-project-path"
                aria-label="目录路径"
                data-testid="add-project-path"
                autoFocus
                value={pathInput}
                placeholder="/path/to/project"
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
              {desktopLocalHub && targetNodeId === LOCAL_NODE_ID && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="desktop-pick-dir-btn"
                  disabled={loadingDir || busy}
                  onClick={async () => {
                    try {
                      const picked = await pickDesktopDirectory(pathInput || undefined);
                      if (picked) {
                        setPathInput(picked);
                        await browse(picked, LOCAL_NODE_ID);
                      }
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : "打开文件夹选择器失败", "error");
                    }
                  }}
                >
                  系统选择
                </Button>
              )}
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
              <div className="flex flex-col gap-2">
                <Label htmlFor="add-project-name" className="text-xs text-muted-foreground">
                  名称
                </Label>
                <Input
                  id="add-project-name"
                  value={nameInput}
                  placeholder="可选"
                  onChange={(e) => setNameInput(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="add-project-privacy" className="text-xs text-muted-foreground">
                  隐私模式
                </Label>
                <SimpleSelect
                  id="add-project-privacy"
                  value={privacyMode}
                  onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                  options={[
                    { value: "local", label: "仅本地" },
                    { value: "tracked", label: "随仓库提交" },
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
              disabled={!canSubmitForNode}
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

export function ProjectSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const settingsProjectId = useUiStore((s) => s.settingsProjectId);
  const section = useUiStore((s) => s.settingsSection);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setSection = useUiStore((s) => s.setSettingsSection);
  const showToast = useUiStore((s) => s.showToast);

  const targetProjectId = settingsProjectId ?? activeProjectId;
  const { data: hub } = useHubStateQuery(open);
  const { data: projectData, isLoading: projectLoading, refetch: refetchProject } = useProjectQuery(targetProjectId, open);
  const project = projectData?.project ?? null;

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
    if (!project) return;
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
  const anyProjectDirty = checksDirty || worktreeDirty || generalDirty;

  const handleDiscardProjectChanges = () => {
    if (!project) return;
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
  };

  const handleInitProject = async () => {
    setInitializing(true);
    try {
      await api.initProject({ name: hubProjectMeta?.name, privacyMode: "local" }, targetProjectId);
      await queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      await refetchProject();
      showToast(`已初始化项目：${displayName}`, "success");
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
          checks: {
            commands: checks
              .filter((c) => c.name.trim() && c.command.trim())
              .map((c) => {
                const matchPaths = (c.matchPaths ?? []).map((p) => p.trim()).filter(Boolean);
                return {
                  id: c.id,
                  name: c.name.trim(),
                  command: c.command.trim(),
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
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) }),
        queryClient.invalidateQueries({ queryKey: qk.hub }),
      ]);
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
          id: "checks",
          label: "Checks",
          icon: ShieldCheck,
          dirty: checksDirty,
        },
        {
          id: "worktree",
          label: "Worktree",
          icon: GitBranch,
          dirty: worktreeDirty,
        },
        {
          id: "mcp",
          label: "MCP",
          icon: Plug,
        },
        {
          id: "general",
          label: "通用",
          icon: SlidersHorizontal,
          dirty: generalDirty,
        },
      ],
    },
  ];

  const appendCheck = () =>
    setChecks((prev) => [
      ...prev,
      { id: `chk-${Date.now().toString(36)}`, name: "Check", command: "" },
    ]);

  const bodyOverride = projectLoading ? (
    <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
      <Spinner className="size-4" />
      <span>加载中…</span>
    </div>
  ) : !project ? (
    <div className="flex flex-col items-start gap-4 py-2">
      <Alert variant="warning">
        <AlertTriangle aria-hidden="true" />
        <AlertTitle>项目尚未初始化</AlertTitle>
        <AlertDescription>
          <code className="font-mono text-xs">{projectData?.root || hubProjectMeta?.root || "-"}</code>
        </AlertDescription>
      </Alert>
      <Button loading={initializing} onClick={() => void handleInitProject()}>
        初始化项目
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
      dirty={anyProjectDirty}
      onDiscard={handleDiscardProjectChanges}
      headerBadge={
        <Badge variant="secondary" size="sm" className="max-w-[180px] shrink-0 truncate font-normal">
          <Folder aria-hidden="true" className="size-3" />
          <span className="truncate">{displayName}</span>
        </Badge>
      }
      groups={groups}
      activeSection={section}
      onSelectSection={setSection}
      bodyOverride={bodyOverride}
      footer={
        project ? (
          <>
            <Button
              type="button"
              data-testid="project-settings-save"
              disabled={saving}
              loading={saving}
              onClick={() => void handleSave()}
            >
              保存
            </Button>
            {anyProjectDirty && (
              <Button
                type="button"
                variant="ghost"
                data-testid="project-settings-discard"
                disabled={saving}
                onClick={handleDiscardProjectChanges}
              >
                放弃
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {section === "checks" && (
        <div className="flex flex-col gap-3 text-xs" data-testid="project-pane-checks">
          {checks.length === 0 ? (
            <Empty className="gap-3 rounded-xl bg-muted px-4 py-8">
              <EmptyHeader className="gap-1">
                <EmptyTitle className="text-sm font-medium">未配置</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="project-add-check-btn"
                  onClick={appendCheck}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加命令</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="divide-y divide-border">
                {checks.map((c, idx) => (
                  <div key={c.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-center gap-2">
                      <Input
                        size="sm"
                        aria-label={`检查名称 #${idx + 1}`}
                        data-testid={`project-check-name-${idx}`}
                        value={c.name}
                        onChange={(e) =>
                          setChecks((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item)),
                          )
                        }
                        placeholder="名称"
                        className="w-36 shrink-0"
                      />
                      <Input
                        size="sm"
                        aria-label={`检查命令 #${idx + 1}`}
                        data-testid={`project-check-command-${idx}`}
                        value={c.command}
                        onChange={(e) =>
                          setChecks((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, command: e.target.value } : item)),
                          )
                        }
                        placeholder="bun run typecheck"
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
                        placeholder="路径过滤（可选），如 src/web/**"
                        className="min-w-[200px] flex-1 font-mono text-xs"
                      />
                    </div>
                  </div>
                ))}
              </div>
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="project-add-check-btn"
                  onClick={appendCheck}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加命令</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {section === "worktree" && (
        <div className="flex flex-col gap-4 text-xs" data-testid="project-pane-worktree">
          <div className="flex flex-col gap-2">
            <Label htmlFor="wt-setup" className="text-xs font-medium text-foreground">
              初始化脚本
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
          <div className="flex flex-col gap-2">
            <Label htmlFor="wt-preview" className="text-xs font-medium text-foreground">
              预览命令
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
          <div className="flex flex-col gap-2">
            <Label htmlFor="wt-idle" className="text-xs font-medium text-foreground">
              空闲回收阈值（小时）
            </Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="wt-idle"
                size="sm"
                type="number"
                min={0}
                value={String(idleHours)}
                onChange={(e) => setIdleHours(Number(e.target.value))}
                className="w-32"
              />
              <Button
                type="button"
                size="sm"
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
                清理空闲 Worktree
              </Button>
            </div>
          </div>
        </div>
      )}

      {section === "mcp" && (
        <McpSettingsSection
          scope="project"
          projectId={targetProjectId}
          open={open && section === "mcp"}
        />
      )}

      {section === "general" && (
        <div className="flex flex-col gap-4 text-xs" data-testid="project-pane-general">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor="proj-privacy" className="text-xs font-medium text-foreground">
                隐私模式
              </Label>
              <SimpleSelect
                id="proj-privacy"
                size="sm"
                value={privacyMode}
                onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                options={[
                  { value: "local", label: "仅本地" },
                  { value: "tracked", label: "随仓库提交" },
                ]}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="proj-lang" className="text-xs font-medium text-foreground">
                输出语言
              </Label>
              <SimpleSelect
                id="proj-lang"
                size="sm"
                value={outputLanguage}
                onValueChange={(v) => setOutputLanguage(v)}
                options={[
                  { value: "inherit", label: "跟随全局" },
                  { value: "zh-CN", label: "简体中文" },
                  { value: "en", label: "English" },
                ]}
              />
            </div>
          </div>

          {projectData?.root && (
            <div className="flex flex-col gap-1 rounded-xl border border-border bg-muted px-3 py-3">
              <span className="text-xs text-muted-foreground">项目目录</span>
              <span className="break-all font-mono text-xs text-foreground">{projectData.root}</span>
            </div>
          )}
        </div>
      )}
    </SettingsDialogLayout>
  );
}
