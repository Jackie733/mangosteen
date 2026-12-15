import * as fs from "node:fs";
import * as path from "node:path";
import { readStagedAttachmentForServe, stageUpload } from "../core/attachments.ts";
import {
  ensureGeneralWorkspaceInitializedSync,
  getProjectStatus,
  getTask,
  initProject,
  isGeneralWorkspacePath,
  isProjectInitialized,
  listTasks,
  updateProjectConfig,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type ModelTarget,
  type PrivacyMode,
  type TaskSummary,
  type WorkspaceKind,
} from "../core/types.ts";
import type { FeishuChannelManager } from "../hub/channels/feishu_manager.ts";
import type { HubExecutor } from "../hub/executor.ts";
import { promoteGeneralTaskToProject } from "../hub/promote.ts";
import {
  deleteCustomAcpAgent,
  readAcpConfigFile,
  sanitizeCustomAcpAgent,
  testCustomAcpAgent,
  tryReadAcpConfigStatus,
  upsertCustomAcpAgent,
} from "../hub/acp_config.ts";
import {
  browseDirectory,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  setActiveGeneralWorkspace,
  setActiveHubProject,
  updateHubPreferences,
  updateHubProject,
  updateHubProjectMeta,
} from "../hub/registry.ts";
import { isHarnessDisabled } from "../hub/model_visibility.ts";
import { sendWebhookNotification } from "../hub/notifications.ts";
import { clearModelCooldown, summarizeTelemetry } from "../hub/telemetry.ts";
import {
  HARNESS_IDS,
  type HubConfig,
  type HubModelVisibilityConfig,
  type HubNotificationsConfig,
  type HubTerminalConfig,
} from "../hub/types.ts";
import { buildLocalProjectSnapshot, jsonResponse, readBody, type LocalProjectSnapshot } from "./project_api.ts";

export const findProjectId = (cfg: HubConfig, root: string): string | undefined => {
  if (root && isGeneralWorkspacePath(root)) return GENERAL_WORKSPACE_ID;
  return cfg.projects.find((project) => project.root === root)?.id;
};

interface HubApiContext {
  defaultRoot: string;
  /** Present in Hub mode only. */
  feishu?: FeishuChannelManager;
  hubMode: boolean;
  executor: HubExecutor;
  reloadWebBundle: (opts?: { manual?: boolean; broadcast?: boolean }) => Promise<{ reloaded: boolean }>;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  closeWatcherFor?: (projectRoot: string) => void;
  stopProjectPreviews?: (projectRoot: string) => void;
  handleProjectApi: (req: Request, url: URL, root: string) => Promise<Response | null>;
}

interface CachedProjectSnapshot {
  snapshot: LocalProjectSnapshot;
  at: number;
}

const PROJECT_SNAPSHOT_TTL_MS = 3_000;

export function createHubApiHandler(context: HubApiContext) {
  const {
    feishu,
    defaultRoot,
    hubMode,
    executor,
    reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews,
    handleProjectApi,
  } = context;

  const resolveGeneralTarget = (): { root: string; projectId: string } => {
    const { root } = ensureGeneralWorkspaceInitializedSync();
    ensureWatcherFor(root);
    return { root, projectId: GENERAL_WORKSPACE_ID };
  };

  const resolveRequestTarget = (
    req: Request,
    url: URL,
    allowEmpty = false,
  ): { root: string; projectId: string | null } | null => {
    const param = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project");
    if (param) {
      if (hubMode && param === GENERAL_WORKSPACE_ID) {
        return resolveGeneralTarget();
      }
      const cfg = readHubConfig();
      const byId = cfg.projects.find((p) => p.id === param);
      if (byId) return { root: byId.root, projectId: byId.id };
      if (!hubMode && param === "default") return { root: defaultRoot, projectId: null };
      if (allowEmpty) return null;
      throw new MangosteenError("not_found", `未找到目标项目: ${param}`);
    }
    if (hubMode) {
      const cfg = readHubConfig();
      if (cfg.activeProjectId === GENERAL_WORKSPACE_ID) {
        return resolveGeneralTarget();
      }
      const active = cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0];
      if (active) return { root: active.root, projectId: active.id };
      return resolveGeneralTarget();
    }
    return { root: defaultRoot, projectId: null };
  };

  const projectSnapshotCache = new Map<string, CachedProjectSnapshot>();
  let statsRefresh: Promise<void> | null = null;
  let statsRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const buildHubProjectsFast = (cfg: HubConfig) => {
    if (!hubMode) return [];
    const activeRuns = executor.listActiveRuns();
    const localRunCounts = new Map<string, number>();
    for (const run of activeRuns) {
      localRunCounts.set(run.root, (localRunCounts.get(run.root) ?? 0) + 1);
    }
    return cfg.projects.map((entry) => {
      const snap = projectSnapshotCache.get(entry.root)?.snapshot ?? buildLocalProjectSnapshot(entry.root, executor);
      projectSnapshotCache.set(entry.root, { snapshot: snap, at: Date.now() });
      return {
        ...entry,
        initialized: snap.initialized,
        isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
        openCount: snap.openCount,
        attentionCount: snap.attentionCount,
        runningCount: localRunCounts.get(entry.root) ?? 0,
      };
    });
  };

  const buildGeneralWorkspaceSummary = (opts: { forceRefresh?: boolean } = {}) => {
    if (!hubMode) return null;
    const { root } = ensureGeneralWorkspaceInitializedSync();
    ensureWatcherFor(root);
    const now = Date.now();
    const cached = projectSnapshotCache.get(root);
    const snap =
      opts.forceRefresh || !cached || now - cached.at > PROJECT_SNAPSHOT_TTL_MS
        ? (() => {
            const next = buildLocalProjectSnapshot(root, executor);
            projectSnapshotCache.set(root, { snapshot: next, at: now });
            return next;
          })()
        : cached.snapshot;
    const runningCount = executor.listActiveRuns(root).length;
    return {
      id: GENERAL_WORKSPACE_ID,
      kind: "general" as const,
      name: GENERAL_WORKSPACE_NAME,
      openCount: snap.openCount,
      attentionCount: snap.attentionCount,
      runningCount,
    };
  };

  const buildHubProjectsSnapshot = (opts: { forceRefresh?: boolean } = {}) => {
    const cfg = readHubConfig();
    if (!hubMode) return { cfg, projects: [] };
    if (opts.forceRefresh) {
      for (const entry of cfg.projects) {
        try {
          projectSnapshotCache.set(entry.root, {
            snapshot: buildLocalProjectSnapshot(entry.root, executor),
            at: Date.now(),
          });
        } catch {
          // Ignore individual project refresh error.
        }
      }
    } else {
      const now = Date.now();
      for (const entry of cfg.projects) {
        const cached = projectSnapshotCache.get(entry.root);
        if (!cached || now - cached.at > PROJECT_SNAPSHOT_TTL_MS) {
          try {
            projectSnapshotCache.set(entry.root, {
              snapshot: buildLocalProjectSnapshot(entry.root, executor),
              at: now,
            });
          } catch {
            // Ignore.
          }
        }
      }
    }
    return { cfg, projects: buildHubProjectsFast(cfg) };
  };

  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/health") {
      return jsonResponse({ ok: true, root: defaultRoot, serverPid: process.pid, hubMode, schemaVersion: 7 });
    }

    if (method === "POST" && pathname === "/api/uploads") {
      const contentLength = Number(req.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new MangosteenError(
          "payload_too_large",
          `附件上传内容超过 ${Math.round(MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024))} MB 上限`,
        );
      }
      const contentType = req.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("multipart/form-data")) {
        throw new MangosteenError("invalid_input", "附件上传必须使用 multipart/form-data");
      }
      const form = await req.formData();
      const files = form.getAll("files").filter((v): v is File => typeof v !== "string");
      if (files.length === 0) {
        throw new MangosteenError("invalid_input", "请选择至少一个附件文件");
      }
      const inputs = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          bytes: Buffer.from(await file.arrayBuffer()),
        })),
      );
      const attachments = stageUpload(inputs);
      return jsonResponse({ attachments }, 201);
    }

    const stagedAttachmentMatch = /^\/api\/uploads\/(ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59})$/.exec(pathname);
    if (method === "GET" && stagedAttachmentMatch) {
      const served = readStagedAttachmentForServe(decodeURIComponent(stagedAttachmentMatch[1]!));
      return new Response(new Uint8Array(served.bytes), { status: 200, headers: served.headers });
    }

    if (method === "GET" && pathname === "/api/hub/state") {
      const forceStats = url.searchParams.get("stats") === "1";
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: forceStats });
      const generalWorkspace = buildGeneralWorkspaceSummary({ forceRefresh: forceStats });
      const harnesses = executor.getHarnessesSnapshot();
      const telemetry = summarizeTelemetry();
      const activeId = hubMode
        ? cfg.activeProjectId === GENERAL_WORKSPACE_ID
          ? GENERAL_WORKSPACE_ID
          : cfg.activeProjectId && projects.some((p) => p.id === cfg.activeProjectId)
            ? cfg.activeProjectId
            : (projects[0]?.id ?? GENERAL_WORKSPACE_ID)
        : null;
      const activeRuns = executor.listActiveRuns().map((run) => ({
        ...run,
        projectId: findProjectId(cfg, run.root),
      }));

      return jsonResponse({
        hubMode,
        activeProjectId: activeId,
        generalWorkspace,
        projects: hubMode ? projects : [],
        harnesses,
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        modelVisibility: cfg.modelVisibility ?? {},
        notifications: cfg.notifications ?? {},
        terminal: cfg.terminal ?? {},
        activeRuns,
        pendingElicitations: executor.listPendingElicitations().map((item) => ({
          ...item,
          projectId: findProjectId(cfg, item.root),
        })),
        cooldownCount: telemetry.activeCooldowns.length,
        activeCooldowns: telemetry.activeCooldowns,
        poolCooldowns: telemetry.poolCooldowns,
      });
    }

    if (method === "PUT" && pathname === "/api/hub/preferences") {
      const body = await readBody(req);
      const outputLanguage = body.outputLanguage !== undefined ? normalizeOutputLanguage(body.outputLanguage) : undefined;
      if (body.outputLanguage !== undefined && !outputLanguage) {
        throw new MangosteenError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
      }
      let modelVisibility: HubModelVisibilityConfig | null | undefined;
      if (body.modelVisibility !== undefined) {
        if (body.modelVisibility === null) {
          modelVisibility = null;
        } else if (typeof body.modelVisibility === "object" && !Array.isArray(body.modelVisibility)) {
          modelVisibility = body.modelVisibility as HubModelVisibilityConfig;
        } else {
          throw new MangosteenError("invalid_input", "modelVisibility 必须为对象或 null");
        }
      }
      let notifications: HubNotificationsConfig | null | undefined;
      if (body.notifications !== undefined) {
        if (body.notifications === null) {
          notifications = null;
        } else if (typeof body.notifications === "object" && !Array.isArray(body.notifications)) {
          notifications = body.notifications as HubNotificationsConfig;
        } else {
          throw new MangosteenError("invalid_input", "notifications 必须为对象或 null");
        }
      }
      let terminal: HubTerminalConfig | null | undefined;
      if (body.terminal !== undefined) {
        if (body.terminal === null) {
          terminal = null;
        } else if (typeof body.terminal === "object" && !Array.isArray(body.terminal)) {
          terminal = body.terminal as HubTerminalConfig;
        } else {
          throw new MangosteenError("invalid_input", "terminal 必须为对象或 null");
        }
      }
      const prevVisibility = readHubConfig().modelVisibility;
      const cfg = updateHubPreferences({ outputLanguage, modelVisibility, notifications, terminal });
      const reenabledAny = HARNESS_IDS.some(
        (id) => isHarnessDisabled(prevVisibility, id) && !isHarnessDisabled(cfg.modelVisibility, id),
      );
      if (reenabledAny) {
        executor.triggerHarnessesCheck();
      }
      broadcastUi({ type: "hub.updated", reason: "preferences.updated", at: Date.now() });
      return jsonResponse({
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        modelVisibility: cfg.modelVisibility ?? {},
        notifications: cfg.notifications ?? {},
        terminal: cfg.terminal ?? {},
      });
    }

    if (pathname === "/api/hub/feishu" || pathname.startsWith("/api/hub/feishu/")) {
      if (!feishu) throw new MangosteenError("capability_unsupported", "仅 Hub 模式支持飞书机器人");
      if (method === "GET" && pathname === "/api/hub/feishu") {
        return jsonResponse(feishu.getSettings());
      }
      if (method === "PUT" && pathname === "/api/hub/feishu") {
        const body = await readBody<unknown>(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new MangosteenError("invalid_input", "请求体必须为 JSON 对象");
        }
        const fields = body as Record<string, unknown>;
        const optionalString = (key: string) => {
          const value = fields[key];
          if (value === undefined || value === null) return undefined;
          if (typeof value !== "string") throw new MangosteenError("invalid_input", `${key} 必须为字符串`);
          return value;
        };
        if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") {
          throw new MangosteenError("invalid_input", "enabled 必须为布尔值");
        }
        if (fields.clearSecret !== undefined && typeof fields.clearSecret !== "boolean") {
          throw new MangosteenError("invalid_input", "clearSecret 必须为布尔值");
        }
        const settings = await feishu.update({
          enabled: fields.enabled as boolean | undefined,
          appId: optionalString("appId"),
          openId: optionalString("openId"),
          defaultProjectId: optionalString("defaultProjectId"),
          appSecret: optionalString("appSecret"),
          clearSecret: fields.clearSecret === true,
        });
        return jsonResponse(settings);
      }
      if (method === "POST" && pathname === "/api/hub/feishu/test") {
        await feishu.sendTest();
        return jsonResponse({ ok: true });
      }
      if (method === "DELETE" && pathname === "/api/hub/feishu/focus") {
        feishu.clearFocus(url.searchParams.get("taskId") ?? undefined);
        return jsonResponse(feishu.getSettings());
      }
      throw new MangosteenError("not_found", "未知的飞书接口");
    }

    if (method === "POST" && pathname === "/api/hub/notifications/test") {
      const body = await readBody<{ webhookUrl?: string; publicBaseUrl?: string }>(req);
      const saved = readHubConfig().notifications;
      const testConfig: HubNotificationsConfig = {
        webhookEnabled: true,
        webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : saved?.webhookUrl,
        publicBaseUrl: typeof body.publicBaseUrl === "string" ? body.publicBaseUrl.trim() : saved?.publicBaseUrl,
      };
      const result = await sendWebhookNotification(
        testConfig,
        {
          kind: "ready_to_deliver",
          projectId: readHubConfig().activeProjectId,
          projectName: readHubConfig().projects.find((p) => p.id === readHubConfig().activeProjectId)?.name,
          taskId: "test-notification",
          taskTitle: "Webhook 连通性测试",
          title: "Mangosteen · 通知通道测试成功",
          body: "当你离开工位时，只有在需要确认信息、检查失败、审查阻塞或可交付时才会推送通知。",
          at: Date.now(),
        },
        { strict: true },
      );
      return jsonResponse({ ok: result.sent, status: result.status });
    }

    if (method === "POST" && pathname === "/api/hub/projects") {
      const body = await readBody(req);
      const rawRoot = typeof body.root === "string" ? body.root : "";
      const initPrivacy = body.initPrivacy === "local" || body.initPrivacy === "tracked" ? (body.initPrivacy as PrivacyMode) : "local";

      const { project } = registerHubProject(rawRoot, {
        name: typeof body.name === "string" ? body.name : undefined,
        activate: body.activate !== false,
      });
      if (!getProjectStatus(project.root).initialized) {
        await initProject(project.root, {
          name: project.name,
          privacyMode: initPrivacy,
        });
      }
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.added", projectId: project.id, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects }, 201);
    }

    const hubActivateMatch = /^\/api\/hub\/projects\/([^/]+)\/activate$/.exec(pathname);
    if (method === "POST" && hubActivateMatch) {
      const projectId = decodeURIComponent(hubActivateMatch[1]!);
      if (hubMode && projectId === GENERAL_WORKSPACE_ID) {
        const { root } = ensureGeneralWorkspaceInitializedSync();
        setActiveGeneralWorkspace();
        ensureWatcherFor(root);
        broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: GENERAL_WORKSPACE_ID, at: Date.now() });
        const { projects } = buildHubProjectsSnapshot();
        const generalWorkspace = buildGeneralWorkspaceSummary();
        return jsonResponse({
          project: generalWorkspace,
          activeProjectId: GENERAL_WORKSPACE_ID,
          generalWorkspace,
          projects,
        });
      }
      const { project } = setActiveHubProject(projectId);
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: project.id, at: project.lastOpenedAt });
      const { cfg, projects } = buildHubProjectsSnapshot();
      return jsonResponse({
        project,
        activeProjectId: cfg.activeProjectId,
        generalWorkspace: buildGeneralWorkspaceSummary(),
        projects,
      });
    }

    if (method === "POST" && pathname === "/api/hub/projects/meta") {
      const body = await readBody(req);
      const id = typeof body.projectId === "string" ? body.projectId.trim() : "";
      if (id === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不支持修改项目属性");
      }
      if (!id || typeof body.pinned !== "boolean") {
        throw new MangosteenError("invalid_input", "请提供 projectId 与 pinned 字段");
      }
      updateHubProjectMeta(id, { pinned: body.pinned });
      broadcastUi({ type: "hub.updated", reason: "project.meta", projectId: id, at: Date.now() });
      return jsonResponse({ ok: true });
    }

    const hubProjectMatch = /^\/api\/hub\/projects\/([^/]+)$/.exec(pathname);
    if (method === "PATCH" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      if (projectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不支持重命名或修改目录");
      }
      const body = await readBody(req);
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
      if (typeof body.root === "string") {
        const candidateRoot = canonicalRoot(body.root.trim());
        if (candidateRoot !== existing.root && executor.listActiveRuns(existing.root).length > 0) {
          throw new MangosteenError("invalid_transition", "该项目有正在运行的任务，请先停止后再修改目录路径");
        }
      }
      const { project, previousRoot } = updateHubProject(projectId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.root === "string" ? { root: body.root } : {}),
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      });
      const rootChanged = project.root !== previousRoot;
      if (rootChanged) {
        stopProjectPreviews?.(previousRoot);
        closeWatcherFor?.(previousRoot);
        projectSnapshotCache.delete(previousRoot);
        projectSnapshotCache.delete(project.root);
        ensureWatcherFor(project.root);
      }
      if (typeof body.name === "string" && isProjectInitialized(project.root)) {
        await updateProjectConfig(project.root, { name: project.name });
      }
      broadcastUi({ type: "hub.updated", reason: "project.updated", projectId: project.id, rootChanged, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, rootChanged, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "DELETE" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      if (projectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不可移除");
      }
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
      if (executor.listActiveRuns(existing.root).length > 0) {
        throw new MangosteenError("invalid_transition", "该项目有正在运行的任务，请先停止后再移除");
      }
      stopProjectPreviews?.(existing.root);
      closeWatcherFor?.(existing.root);
      projectSnapshotCache.delete(existing.root);
      const cfg = removeHubProject(projectId);
      broadcastUi({ type: "hub.updated", reason: "project.removed", projectId, at: Date.now() });
      return jsonResponse({
        activeProjectId: cfg.activeProjectId ?? (hubMode ? GENERAL_WORKSPACE_ID : null),
        generalWorkspace: buildGeneralWorkspaceSummary(),
        projects: buildHubProjectsSnapshot().projects,
      });
    }

    if (method === "GET" && pathname === "/api/fs/browse") {
      return jsonResponse(browseDirectory(url.searchParams.get("path") ?? undefined));
    }

    if (method === "GET" && pathname === "/api/hub/harnesses") {
      return jsonResponse({ harnesses: executor.getHarnessesSnapshot() });
    }

    if (pathname === "/api/hub/acp-agents") {
      if (method === "GET") {
        const status = tryReadAcpConfigStatus();
        if (!status.ok) {
          return jsonResponse({
            ok: false,
            configPath: status.configPath,
            error: status.error,
            messageKey: status.messageKey,
            agents: [],
          });
        }
        return jsonResponse({
          ok: true,
          configPath: status.configPath,
          agents: status.config.agents.map(sanitizeCustomAcpAgent),
        });
      }
      if (method === "PUT") {
        const body = await readBody(req);
        const updated = upsertCustomAcpAgent(body);
        executor.triggerHarnessesCheck();
        broadcastUi({ type: "hub.updated", reason: "acp_agents.updated", at: Date.now() });
        return jsonResponse({
          ok: true,
          agents: updated.agents.map(sanitizeCustomAcpAgent),
        });
      }
    }

    const acpAgentMatch = /^\/api\/hub\/acp-agents\/([a-z0-9][a-z0-9-]{0,31})(?:\/(test))?$/.exec(pathname);
    if (acpAgentMatch) {
      const agentId = acpAgentMatch[1]!;
      const subAction = acpAgentMatch[2];
      if (method === "DELETE" && !subAction) {
        const res = deleteCustomAcpAgent(agentId);
        if (!res.removed) {
          throw new MangosteenError("not_found", `未找到自定义 ACP Agent: ${agentId}`);
        }
        executor.triggerHarnessesCheck();
        broadcastUi({ type: "hub.updated", reason: "acp_agents.updated", at: Date.now() });
        return jsonResponse({
          ok: true,
          removed: true,
          agents: res.config.agents.map(sanitizeCustomAcpAgent),
        });
      }
      if (method === "POST" && subAction === "test") {
        const cfg = readAcpConfigFile();
        const agent = cfg.agents.find((a) => a.id === agentId);
        if (!agent) {
          throw new MangosteenError("not_found", `未找到自定义 ACP Agent: ${agentId}`);
        }
        const result = await testCustomAcpAgent(agent, { cwd: defaultRoot });
        return jsonResponse(result);
      }
    }

    if (method === "POST" && pathname === "/api/hub/harnesses/refresh") {
      return jsonResponse({ harnesses: await executor.refreshHarnesses() });
    }

    if (method === "POST" && pathname === "/api/hub/telemetry/clear-cooldown") {
      const body = await readBody(req);
      clearModelCooldown(
        typeof body.harness === "string" ? body.harness : undefined,
        typeof body.model === "string" ? body.model : undefined,
      );
      broadcastUi({ type: "hub.updated", reason: "telemetry.cleared", at: Date.now() });
      return jsonResponse({ telemetry: summarizeTelemetry() });
    }

    if (method === "POST" && pathname === "/api/hub/reload-web") {
      const res = await reloadWebBundle({ manual: true });
      return jsonResponse({ ok: true, ...res });
    }

    if (method === "GET" && pathname === "/api/runs/elicitations") {
      const cfg = hubMode ? readHubConfig() : null;
      const elicitations = executor.listPendingElicitations().map((item) => ({
        ...item,
        ...(cfg ? { projectId: findProjectId(cfg, item.root) } : {}),
      }));
      return jsonResponse({ elicitations });
    }

    // Hub-wide cross-workspace attention queue (general workspace + all registered projects)
    if (method === "GET" && pathname === "/api/hub/attention") {
      const cfg = hubMode ? readHubConfig() : null;
      const workspaces: Array<{
        projectId: string | null;
        projectName: string;
        workspaceKind: WorkspaceKind;
        root: string;
      }> = [];
      if (hubMode && cfg) {
        const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
        workspaces.push({
          projectId: GENERAL_WORKSPACE_ID,
          projectName: GENERAL_WORKSPACE_NAME,
          workspaceKind: "general",
          root: generalRoot,
        });
        for (const proj of cfg.projects) {
          workspaces.push({
            projectId: proj.id,
            projectName: proj.name,
            workspaceKind: "project",
            root: proj.root,
          });
        }
      } else {
        const localStatus = getProjectStatus(defaultRoot);
        workspaces.push({
          projectId: null,
          projectName: localStatus.project?.name || path.basename(defaultRoot) || "当前项目",
          workspaceKind: "project",
          root: defaultRoot,
        });
      }

      const attentionStatuses = new Set(["needs_attention", "checks_failed", "review_concern", "ready_to_deliver"]);
      const tasks: Array<
        TaskSummary & { projectId: string | null; projectName: string; workspaceKind: WorkspaceKind }
      > = [];
      const workspaceByRoot = new Map<string, { projectId: string | null; projectName: string; workspaceKind: WorkspaceKind }>();

      for (const ws of workspaces) {
        workspaceByRoot.set(ws.root, {
          projectId: ws.projectId,
          projectName: ws.projectName,
          workspaceKind: ws.workspaceKind,
        });
        try {
          const runtime = executor.getRuntimeSignalsForRoot(ws.root);
          const openTasks = listTasks(ws.root, { scope: "open", runtimeByTaskId: runtime });
          for (const task of openTasks) {
            if (!attentionStatuses.has(task.derivedStatus)) continue;
            tasks.push({
              ...task,
              projectId: ws.projectId,
              projectName: ws.projectName,
              workspaceKind: ws.workspaceKind,
            });
          }
        } catch {
          // Skip unreadable or uninitialized workspaces.
        }
      }

      const elicitations = executor.listPendingElicitations().map((item) => {
        const ws = workspaceByRoot.get(item.root);
        return {
          ...item,
          projectId: ws ? ws.projectId : (cfg ? findProjectId(cfg, item.root) : undefined),
          projectName: ws?.projectName,
          workspaceKind: ws?.workspaceKind,
        };
      });

      return jsonResponse({ tasks, elicitations });
    }

    // Promote a general conversation into a project task (cross-root)
    const promoteMatch = /^\/api\/tasks\/(task-[a-z0-9]{6,24})\/promote$/.exec(pathname);
    if (method === "POST" && promoteMatch) {
      if (!hubMode) {
        throw new MangosteenError("invalid_input", "仅多项目 Hub 模式支持将通用会话转入项目");
      }
      const sourceTaskId = promoteMatch[1]!;
      const sourceTarget = resolveRequestTarget(req, url)!;
      if (sourceTarget.projectId !== GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "仅支持从通用会话转入本地项目");
      }
      const body = await readBody<{
        targetProjectId?: string;
        title?: string;
        useWorktree?: boolean;
        initialPrompt?: string;
        runnerOverride?: ModelTarget;
      }>(req);
      const targetProjectId = typeof body.targetProjectId === "string" ? body.targetProjectId.trim() : "";
      if (!targetProjectId || targetProjectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "请选择有效的目标本地项目");
      }
      const cfg = readHubConfig();
      const targetProject = cfg.projects.find((p) => p.id === targetProjectId);
      if (!targetProject) {
        throw new MangosteenError("not_found", `未找到目标项目: ${targetProjectId}`);
      }

      const promoted = await promoteGeneralTaskToProject({
        sourceRoot: sourceTarget.root,
        sourceTaskId,
        targetRoot: targetProject.root,
        title: typeof body.title === "string" ? body.title : undefined,
        useWorktree: body.useWorktree,
      });

      setActiveHubProject(targetProject.id);
      ensureWatcherFor(targetProject.root);

      let dispatchResult = null;
      let dispatchError: string | null = null;
      if (typeof body.initialPrompt === "string" && body.initialPrompt.trim()) {
        try {
          dispatchResult = await executor.dispatchTaskTurn(targetProject.root, promoted.task.id, {
            text: body.initialPrompt.trim(),
            mode: "auto",
            runnerOverride: body.runnerOverride,
            dispatch: "send",
          });
        } catch (err) {
          dispatchError = err instanceof Error ? err.message : String(err);
        }
      }

      const runtime = executor.getRuntimeSignalsForRoot(targetProject.root).get(promoted.task.id);
      const detail = getTask(targetProject.root, promoted.task.id, { runtime });
      projectSnapshotCache.delete(targetProject.root);
      broadcastUi({
        type: "task.updated",
        root: targetProject.root,
        projectId: targetProject.id,
        taskId: promoted.task.id,
      });
      broadcastUi({
        type: "hub.updated",
        reason: "task.promoted",
        projectId: targetProject.id,
        at: Date.now(),
      });

      return jsonResponse(
        {
          projectId: targetProject.id,
          projectName: targetProject.name,
          detail,
          copiedPlan: promoted.copiedPlan,
          copiedAttachmentsCount: promoted.copiedAttachmentsCount,
          hasSummary: promoted.hasSummary,
          dispatch: dispatchResult,
          ...(dispatchError ? { dispatchError } : {}),
        },
        201,
      );
    }

    // Project-scoped routes (?project=<id> or default)
    const target = resolveRequestTarget(req, url)!;
    const handled = await handleProjectApi(req, url, target.root);
    if (handled) return handled;

    return jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${pathname}` } }, 404);
  };

  return Object.assign(handleApi, {
    stop() {
      stopped = true;
      void statsRefresh;
      clearTimeout(statsRefreshTimer);
      statsRefreshTimer = undefined;
    },
  });
}
