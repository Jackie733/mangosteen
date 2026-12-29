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
  PROJECT_SHELL_PREFERENCES,
  type PrivacyMode,
  type ProjectChecksConfig,
  type ProjectGitHubConfig,
  type ProjectShellPreference,
  type ProjectWorktreeConfig,
} from "../../core/types.ts";
import {
  createProjectMcpServer,
  deleteProjectMcpServer,
  readGlobalMcpConfig,
  readProjectMcpConfig,
  sanitizeMcpServer,
  testMcpServerConfig,
  upsertProjectMcpServer,
  type McpServerUpsertInput,
} from "../../hub/mcp_config.ts";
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
  _reqCtx?: { isLocal?: boolean },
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
      : status.project?.github?.defaultBaseBranch?.trim() || null;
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
      shell?: string | null;
      /** @deprecated Legacy field tolerated for compatibility and stripped on save. */
      automation?: Record<string, unknown>;
      checks?: ProjectChecksConfig;
      github?: ProjectGitHubConfig | null;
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
      ...(body.shell === null
        ? { shell: null }
        : body.shell !== undefined
          ? (() => {
              const trimmed = String(body.shell).trim();
              if (!(PROJECT_SHELL_PREFERENCES as readonly string[]).includes(trimmed)) {
                throw new MangosteenError("invalid_input", `不支持的项目 Shell 类型: ${trimmed}`);
              }
              return { shell: trimmed as ProjectShellPreference };
            })()
          : {}),
      ...(body.checks !== undefined ? { checks: body.checks } : {}),
      ...(body.github !== undefined ? { github: body.github } : {}),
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
      isTaskActive: (taskId) => ctx.executor.isTaskBusy(base, taskId, { ignoreExclusive: true }),
      withTaskLock: (taskId, fn) =>
        ctx.executor.withExclusiveTaskLock(base, taskId, "任务正在运行，跳过空闲工作区回收", fn),
      onBeforeRecycleTask: (taskId) => ctx.executor.evictTaskWorkers(base, taskId, "idle_recycle"),
      overrideIdleHours: typeof body.idleHours === "number" ? body.idleHours : 0,
    });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ recycled });
  }

  if (pathname === "/api/project/mcp") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持项目级 MCP 配置，请在全局设置中配置");
    }
    if (method === "GET") {
      const projectCfg = readProjectMcpConfig(base);
      const globalCfg = readGlobalMcpConfig();
      return jsonResponse({
        ok: true,
        servers: projectCfg.servers.map((s) => sanitizeMcpServer(s, "project")),
        globalServers: globalCfg.servers.map((s) => sanitizeMcpServer(s, "global")),
      });
    }
    if (method === "POST") {
      const body = await readBody<McpServerUpsertInput>(req);
      const created = createProjectMcpServer(base, body);
      ctx.executor.evictProjectWorkers(base, "project_mcp_created");
      ctx.broadcastUi({ type: "project.updated", root: base });
      return jsonResponse(
        {
          ok: true,
          servers: created.servers.map((s) => sanitizeMcpServer(s, "project")),
        },
        201,
      );
    }
    if (method === "PUT") {
      const body = await readBody<McpServerUpsertInput>(req);
      const updated = upsertProjectMcpServer(base, body);
      ctx.executor.evictProjectWorkers(base, "project_mcp_updated");
      ctx.broadcastUi({ type: "project.updated", root: base });
      return jsonResponse({
        ok: true,
        servers: updated.servers.map((s) => sanitizeMcpServer(s, "project")),
      });
    }
  }

  const projectMcpMatch = /^\/api\/project\/mcp\/([a-z0-9][a-z0-9_-]{0,47})(?:\/(test))?$/.exec(pathname);
  if (projectMcpMatch) {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持项目级 MCP 配置");
    }
    const serverId = projectMcpMatch[1]!;
    const subAction = projectMcpMatch[2];
    if (method === "DELETE" && !subAction) {
      const res = deleteProjectMcpServer(base, serverId);
      if (!res.removed) {
        throw new MangosteenError("not_found", `未找到项目级 MCP Server: ${serverId}`);
      }
      ctx.executor.evictProjectWorkers(base, "project_mcp_deleted");
      ctx.broadcastUi({ type: "project.updated", root: base });
      return jsonResponse({
        ok: true,
        removed: true,
        servers: res.config.servers.map((s) => sanitizeMcpServer(s, "project")),
      });
    }
    if (method === "POST" && subAction === "test") {
      const projectCfg = readProjectMcpConfig(base);
      const projectServer = projectCfg.servers.find((s) => s.id === serverId);
      const globalServer = projectServer ? undefined : readGlobalMcpConfig().servers.find((s) => s.id === serverId);
      const target = projectServer ?? globalServer;
      if (!target) {
        throw new MangosteenError("not_found", `未找到 MCP Server: ${serverId}`);
      }
      const result = await testMcpServerConfig(target, {
        scope: projectServer ? "project" : "global",
        projectRoot: base,
      });
      return jsonResponse(result);
    }
  }

  return null;
}
