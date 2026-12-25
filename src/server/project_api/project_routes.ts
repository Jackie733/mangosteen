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
  getGitRemoteUrl,
  listProjectBranches,
  readCurrentGitBranch,
  resolveDefaultBaseBranch,
} from "../../core/git.ts";
import {
  extractGiteeOwner,
  inspectGiteeEnvironment,
  parseGiteeRepoFromRemoteUrl,
} from "../../core/gitee.ts";
import { normalizeOutputLanguage } from "../../core/language.ts";
import {
  type BranchRefSource,
  type PrivacyMode,
  type ProjectChecksConfig,
  type ProjectGitHubConfig,
  type ProjectGiteeConfig,
  type ProjectWorktreeConfig,
} from "../../core/types.ts";
import {
  clearProjectGiteeToken,
  resolveProjectGiteeDeps,
  resolveProjectGiteeTokenInfo,
  writeProjectGiteeToken,
} from "../../hub/gitee_secrets.ts";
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
  reqCtx?: { isLocal?: boolean },
): Promise<Response | null> {
  const isLocal = reqCtx?.isLocal === true;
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
      /** @deprecated Legacy field tolerated for compatibility and stripped on save. */
      automation?: Record<string, unknown>;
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

  if (method === "GET" && pathname === "/api/project/gitee/status") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持 Gitee 项目集成");
    }
    const status = getProjectStatus(base);
    const remoteUrl = ctx.giteeDeps?.getRemoteUrl
      ? await ctx.giteeDeps.getRemoteUrl(base)
      : await getGitRemoteUrl(base);
    const detectedRepo = parseGiteeRepoFromRemoteUrl(remoteUrl);
    const detectedEnterprise = extractGiteeOwner(detectedRepo);
    const detectedBaseBranch = ctx.giteeDeps?.resolveDefaultBaseBranch
      ? await ctx.giteeDeps.resolveDefaultBaseBranch(base)
      : await resolveDefaultBaseBranch(base);
    const tokenInfo = resolveProjectGiteeTokenInfo(base, {
      ...(ctx.giteeDeps?.enterpriseToken !== undefined ? { overrideToken: ctx.giteeDeps.enterpriseToken } : {}),
    });
    return jsonResponse({
      config: status.project?.gitee ?? null,
      detectedRepo,
      detectedEnterprise,
      detectedBaseBranch: detectedBaseBranch ?? "master",
      tokenSource: tokenInfo.source,
      projectTokenSet: tokenInfo.projectTokenSet,
      envTokenSet: tokenInfo.envTokenSet,
    });
  }

  if (method === "POST" && pathname === "/api/project/gitee/test") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持 Gitee 项目集成");
    }
    const body = await readBody<{
      repo?: string;
      enterprise?: string;
      defaultBaseBranch?: string;
      token?: string;
    }>(req);
    const current = getProjectStatus(base).project?.gitee ?? null;
    const draftConfig: ProjectGiteeConfig = {
      ...(body.repo !== undefined
        ? body.repo.trim()
          ? { repo: body.repo.trim() }
          : {}
        : current?.repo
          ? { repo: current.repo }
          : {}),
      ...(body.enterprise !== undefined
        ? body.enterprise.trim()
          ? { enterprise: body.enterprise.trim() }
          : {}
        : current?.enterprise
          ? { enterprise: current.enterprise }
          : {}),
      ...(body.defaultBaseBranch !== undefined
        ? body.defaultBaseBranch.trim()
          ? { defaultBaseBranch: body.defaultBaseBranch.trim() }
          : {}
        : current?.defaultBaseBranch
          ? { defaultBaseBranch: current.defaultBaseBranch }
          : {}),
    };
    const draftToken = typeof body.token === "string" && body.token.trim() ? body.token.trim() : undefined;
    const effectiveDeps = draftToken
      ? { ...(ctx.giteeDeps ?? {}), enterpriseToken: draftToken }
      : resolveProjectGiteeDeps(base, ctx.giteeDeps);
    const testStatus = await inspectGiteeEnvironment(base, draftConfig, effectiveDeps);
    const tokenInfo = resolveProjectGiteeTokenInfo(base, {
      ...(ctx.giteeDeps?.enterpriseToken !== undefined ? { overrideToken: ctx.giteeDeps.enterpriseToken } : {}),
    });
    return jsonResponse({
      status: testStatus,
      tokenSource: draftToken ? "override" : tokenInfo.source,
      projectTokenSet: tokenInfo.projectTokenSet,
      envTokenSet: tokenInfo.envTokenSet,
    });
  }

  if (method === "PUT" && pathname === "/api/project/gitee/token") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持配置项目级 Gitee 令牌");
    }
    const body = await readBody<{ token?: string }>(req);
    if (typeof body.token !== "string" || !body.token.trim()) {
      throw new MangosteenError("invalid_input", "请提供有效的 Gitee 企业访问令牌");
    }
    writeProjectGiteeToken(base, body.token);
    ctx.executor.evictProjectWorkers(base, "gitee_token_updated");
    ctx.broadcastUi({ type: "project.updated", root: base });
    const tokenInfo = resolveProjectGiteeTokenInfo(base);
    return jsonResponse({
      ok: true,
      tokenSource: tokenInfo.source,
      projectTokenSet: tokenInfo.projectTokenSet,
      envTokenSet: tokenInfo.envTokenSet,
    });
  }

  if (method === "DELETE" && pathname === "/api/project/gitee/token") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持清除项目级 Gitee 令牌");
    }
    clearProjectGiteeToken(base);
    ctx.executor.evictProjectWorkers(base, "gitee_token_cleared");
    ctx.broadcastUi({ type: "project.updated", root: base });
    const tokenInfo = resolveProjectGiteeTokenInfo(base);
    return jsonResponse({
      ok: true,
      tokenSource: tokenInfo.source,
      projectTokenSet: tokenInfo.projectTokenSet,
      envTokenSet: tokenInfo.envTokenSet,
    });
  }

  if (pathname === "/api/project/mcp") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "内置通用会话空间不支持项目级 MCP 配置，请在全局设置中配置");
    }
    if (method !== "GET" && !isLocal) {
      throw new MangosteenError("forbidden", "仅允许在本机管理项目级 MCP Server");
    }
    if (method === "GET") {
      const projectCfg = readProjectMcpConfig(base);
      const globalCfg = readGlobalMcpConfig();
      const tokenInfo = resolveProjectGiteeTokenInfo(base, {
        ...(ctx.giteeDeps?.enterpriseToken !== undefined ? { overrideToken: ctx.giteeDeps.enterpriseToken } : {}),
      });
      return jsonResponse({
        ok: true,
        servers: projectCfg.servers.map((s) => sanitizeMcpServer(s, "project")),
        globalServers: globalCfg.servers.map((s) => sanitizeMcpServer(s, "global")),
        giteeTokenAvailable: Boolean(tokenInfo.token),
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
    if (!isLocal) {
      throw new MangosteenError("forbidden", "仅允许在本机管理或测试项目级 MCP Server");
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
