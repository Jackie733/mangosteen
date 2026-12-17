import {
  detectWorktreeFileOverlaps,
  discoverProjectSkills,
  discoverUserSkills,
  getProjectStatus,
  initProject,
  isGeneralWorkspace,
  isGeneralWorkspaceMeta,
  isProjectInitialized,
  readTaskIndex,
  recycleIdleCleanWorktrees,
  resolveWorkspaceKind,
  updateProjectConfig,
  type WorktreeFileOverlap,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import {
  checkoutMainWorkspaceBranch,
  createLocalBranchFromRef,
  fetchProjectBranches,
  listProjectBranches,
  readCurrentGitBranch,
  resolveDefaultBaseBranch,
} from "../../core/git.ts";
import { normalizeOutputLanguage } from "../../core/language.ts";
import {
  type BranchRefSource,
  type PrivacyMode,
  type ProjectAutomationConfig,
  type ProjectChecksConfig,
  type ProjectGitHubConfig,
  type ProjectGiteeConfig,
  type ProjectWorktreeConfig,
} from "../../core/types.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

const OVERLAP_CACHE_TTL_MS = 2_500;
const overlapCache = new Map<string, { at: number; overlaps: Record<string, WorktreeFileOverlap[]> }>();

export async function handleProjectRoutes(
  req: Request,
  _url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  if (method === "GET" && pathname === "/api/project") {
    const status = getProjectStatus(base);
    const workspaceKind = resolveWorkspaceKind(status.project);
    const isGeneral = isGeneralWorkspaceMeta(status.project);
    const skills = isGeneral
      ? discoverUserSkills()
      : status.initialized
        ? discoverProjectSkills(base)
        : [];
    const currentBranch = isGeneral ? null : await readCurrentGitBranch(base);
    const configuredDefaultBranch = isGeneral
      ? null
      : status.project?.github?.defaultBaseBranch?.trim() ||
        status.project?.gitee?.defaultBaseBranch?.trim() ||
        null;
    const defaultBranch = isGeneral
      ? null
      : configuredDefaultBranch ||
        (await resolveDefaultBaseBranch(base)) ||
        currentBranch;
    return jsonResponse({
      ...status,
      workspaceKind,
      currentBranch,
      defaultBranch,
      skills,
      activeRuns: ctx.executor.listActiveRuns(base),
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  if (method === "POST" && pathname === "/api/project/init") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间无需手动初始化");
    }
    const body = await readBody<{
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: string;
    }>(req);
    const project = await initProject(base, {
      name: body.name,
      privacyMode: body.privacyMode === "tracked" ? "tracked" : "local",
      outputLanguage: normalizeOutputLanguage(body.outputLanguage),
    });
    ctx.ensureWatcherFor?.(base);
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ project }, 201);
  }

  if (method === "PATCH" && pathname === "/api/project") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持修改项目配置");
    }
    const body = await readBody<{
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: string | null;
      automation?: Partial<ProjectAutomationConfig>;
      checks?: ProjectChecksConfig;
      github?: ProjectGitHubConfig | null;
      gitee?: ProjectGiteeConfig | null;
      worktree?: Partial<ProjectWorktreeConfig>;
    }>(req);
    const project = await updateProjectConfig(base, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.privacyMode !== undefined ? { privacyMode: body.privacyMode } : {}),
      ...(body.outputLanguage === null
        ? { outputLanguage: null }
        : body.outputLanguage !== undefined
          ? { outputLanguage: normalizeOutputLanguage(body.outputLanguage) }
          : {}),
      ...(body.automation !== undefined ? { automation: body.automation } : {}),
      ...(body.checks !== undefined ? { checks: body.checks } : {}),
      ...(body.github !== undefined ? { github: body.github } : {}),
      ...(body.gitee !== undefined ? { gitee: body.gitee } : {}),
      ...(body.worktree !== undefined ? { worktree: body.worktree } : {}),
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ project });
  }

  if (method === "GET" && pathname === "/api/skills") {
    return jsonResponse({ skills: discoverProjectSkills(base) });
  }

  if (method === "GET" && pathname === "/api/project/branches") {
    const branches = await listProjectBranches(base);
    return jsonResponse(branches);
  }

  if (method === "POST" && pathname === "/api/project/branches/fetch") {
    const body = await readBody<{ remote?: string }>(req);
    const branches = await fetchProjectBranches(base, body.remote);
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse(branches);
  }

  if (method === "POST" && pathname === "/api/project/branches/create") {
    const body = await readBody<{
      newBranch?: string;
      fromBranch?: string;
      fromSource?: BranchRefSource;
      remote?: string;
    }>(req);
    if (!body.newBranch?.trim() || !body.fromBranch?.trim()) {
      throw new MangosteenError("invalid_input", "请提供新分支名与起点分支");
    }
    const created = await createLocalBranchFromRef(base, {
      newBranch: body.newBranch.trim(),
      fromBranch: body.fromBranch.trim(),
      fromSource: body.fromSource === "remote" ? "remote" : "local",
      remote: body.remote,
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse(created, 201);
  }

  if (method === "POST" && pathname === "/api/project/branches/checkout") {
    const body = await readBody<{
      branch?: string;
      source?: BranchRefSource;
      remote?: string;
    }>(req);
    if (!body.branch?.trim()) {
      throw new MangosteenError("invalid_input", "请提供要切换的目标分支名");
    }
    const activeIds = ctx.executor.getActiveTaskIdsForRoot(base);
    const hasActiveMainDirTask =
      activeIds.size > 0 &&
      isProjectInitialized(base) &&
      readTaskIndex(base).tasks.some((t) => activeIds.has(t.id) && !t.worktreePath);
    const switched = await checkoutMainWorkspaceBranch(base, {
      branch: body.branch.trim(),
      source: body.source === "remote" ? "remote" : "local",
      remote: body.remote,
      hasActiveMainDirTask,
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse(switched);
  }

  if (method === "GET" && pathname === "/api/worktrees/overlaps") {
    if (isGeneralWorkspace(base)) {
      return jsonResponse({ overlaps: {} });
    }
    const cached = overlapCache.get(base);
    const now = Date.now();
    if (cached && now - cached.at < OVERLAP_CACHE_TTL_MS) {
      return jsonResponse({ overlaps: cached.overlaps });
    }
    const overlaps = await detectWorktreeFileOverlaps(base);
    overlapCache.set(base, { at: now, overlaps });
    return jsonResponse({ overlaps });
  }

  if (method === "POST" && pathname === "/api/worktrees/recycle") {
    if (isGeneralWorkspace(base)) {
      return jsonResponse({ recycled: [] });
    }
    const body = await readBody<{ idleHours?: number }>(req);
    const activeIds = ctx.executor.getActiveTaskIdsForRoot(base);
    const recycled = await recycleIdleCleanWorktrees(base, {
      activeTaskIds: activeIds,
      overrideIdleHours: typeof body.idleHours === "number" ? body.idleHours : 0,
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ recycled });
  }

  if (method === "GET" && pathname === "/api/runs/active") {
    return jsonResponse({
      runs: ctx.executor.listActiveRuns(base),
      pendingElicitations: ctx.executor.listPendingElicitations(base),
    });
  }

  return null;
}
