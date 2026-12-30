import type { ServerWebSocket } from "bun";
import { GENERAL_WORKSPACE_ID, SCHEMA_VERSION, type TaskDetail, type TaskSummary } from "../../src/core/types.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import type { AutomationService } from "../../src/hub/automations.ts";
import { handleAutomationApi } from "../../src/server/automation_api.ts";

export interface MockDeviceProjectSpec {
  id: string;
  name: string;
  root: string;
  isGitRepo?: boolean;
  defaultBranch?: string;
  tasks: Array<{
    id: string;
    title: string;
    branch: string;
    baseBranch: string;
    userPrompt: string;
    assistantReply: string;
    diffStats?: { filesChanged: number; additions: number; deletions: number };
  }>;
}

export interface MockDeviceHubSpec {
  profileId: string;
  runtimeId: string;
  deviceName: string;
  generation: number;
  projects: MockDeviceProjectSpec[];
  generalTasks?: Array<{
    id: string;
    title: string;
    userPrompt: string;
    assistantReply: string;
    planMarkdown?: string | null;
  }>;
  automations?: AutomationService;
}

export interface RunningMockDeviceHub {
  url: string;
  port: number;
  wsUrls: string[];
  activeWsCount: () => number;
  broadcast: (event: Record<string, unknown>) => void;
  stop: () => void;
}

function buildTaskDetail(
  spec: MockDeviceProjectSpec["tasks"][number],
  projectRoot: string,
  now: number,
): TaskDetail {
  const diffStats = spec.diffStats ?? { filesChanged: 2, additions: 42, deletions: 8 };
  return {
    state: {
      schemaVersion: SCHEMA_VERSION,
      id: spec.id,
      title: spec.title,
      status: "open",
      mode: "auto",
      tier: "standard",
      revision: 3,
      createdAt: now - 300_000,
      updatedAt: now - 30_000,
      worktree: {
        enabled: true,
        branchMode: "spawn",
        branch: spec.branch,
        baseBranch: spec.baseBranch,
        baseHead: "abc1234",
        path: `${projectRoot}/.worktrees/${spec.id}`,
      },
      messages: [
        {
          id: `${spec.id}-m1`,
          role: "user",
          text: spec.userPrompt,
          at: now - 240_000,
        },
        {
          id: `${spec.id}-m2`,
          role: "assistant",
          text: spec.assistantReply,
          at: now - 120_000,
          runId: `${spec.id}-run0`,
          harness: "codex",
          model: "gpt-5.4",
        },
      ],
      runs: [
        {
          id: `${spec.id}-run0`,
          taskId: spec.id,
          action: "turn",
          harness: "codex",
          model: "gpt-5.4",
          status: "succeeded",
          startedAt: now - 230_000,
          endedAt: now - 120_000,
          exitCode: 0,
          durationMs: 110_000,
          logPath: `${projectRoot}/.mangosteen/tasks/${spec.id}/runs/${spec.id}-run0.log`,
          codeChanged: true,
        },
      ],
      providerSessions: {},
      attachments: [],
      queuedTurns: [],
      attentionReason: null,
      latestChecks: null,
      latestReview: null,
      delivery: null,
    },
    derivedStatus: "idle",
    isRunning: false,
    waitingElicitationCount: 0,
    planMarkdown: null,
    diffStats,
    currentCodeTreeHash: null,
    checksStale: false,
    reviewStale: false,
  };
}

function buildTaskSummary(detail: TaskDetail): TaskSummary {
  const s = detail.state;
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    mode: s.mode,
    tier: s.tier,
    branch: s.worktree.branch,
    baseBranch: s.worktree.baseBranch,
    branchMode: s.worktree.branchMode,
    worktreePath: s.worktree.path,
    hasPlan: Boolean(detail.planMarkdown),
    messageCount: s.messages.length,
    queuedCount: s.queuedTurns.length,
    checksAllPassed: null,
    reviewVerdict: null,
    hasDelivery: false,
    pr: null,
    attentionReason: null,
    diffStats: detail.diffStats,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    derivedStatus: detail.derivedStatus,
    isRunning: detail.isRunning,
    waitingElicitationCount: detail.waitingElicitationCount,
  };
}

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, X-Mangosteen-Project, X-Mangosteen-Node, X-Mangosteen-Generation, Accept, Cache-Control",
    Vary: "Origin",
  };
}

function jsonResponse(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeadersFor(req),
    },
  });
}

export function startMockDeviceHub(spec: MockDeviceHubSpec): RunningMockDeviceHub {
  const now = Date.now();
  const sockets = new Set<ServerWebSocket<{ pathAndQuery: string }>>();
  const wsUrls: string[] = [];
  let activeProjectId: string | null = spec.projects[0]?.id ?? GENERAL_WORKSPACE_ID;

  const detailsByProject = new Map<string, Map<string, TaskDetail>>();
  const summariesByProject = new Map<string, TaskSummary[]>();

  detailsByProject.set(GENERAL_WORKSPACE_ID, new Map());
  summariesByProject.set(GENERAL_WORKSPACE_ID, []);

  if (spec.generalTasks && spec.generalTasks.length > 0) {
    const genMap = detailsByProject.get(GENERAL_WORKSPACE_ID)!;
    const genList = summariesByProject.get(GENERAL_WORKSPACE_ID)!;
    for (const gt of spec.generalTasks) {
      const detail = buildTaskDetail(
        {
          id: gt.id,
          title: gt.title,
          branch: "",
          baseBranch: "",
          userPrompt: gt.userPrompt,
          assistantReply: gt.assistantReply,
          diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
        },
        "/tmp/general",
        now,
      );
      detail.state.worktree = { enabled: false, branchMode: "main_dir", branchOwned: false, branch: null, baseBranch: null, baseHead: null, path: null };
      detail.planMarkdown = gt.planMarkdown ?? null;
      genMap.set(gt.id, detail);
      genList.push(buildTaskSummary(detail));
    }
  }

  for (const proj of spec.projects) {
    const taskMap = new Map<string, TaskDetail>();
    const list: TaskSummary[] = [];
    for (const t of proj.tasks) {
      const detail = buildTaskDetail(t, proj.root, now);
      taskMap.set(t.id, detail);
      list.push(buildTaskSummary(detail));
    }
    detailsByProject.set(proj.id, taskMap);
    summariesByProject.set(proj.id, list);
  }

  const harnesses: HarnessInfo[] = [
    {
      id: "codex",
      label: "Codex",
      subscription: "ChatGPT Plus / Pro",
      installed: true,
      executable: "/usr/local/bin/codex",
      models: [
        {
          id: "gpt-5.4",
          label: "GPT-5.4",
          provider: "openai",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        {
          id: "gpt-5.3-codex",
          label: "GPT-5.3 Codex",
          provider: "openai",
          tier: "balanced",
          source: "detected",
        },
      ],
      defaultModel: "gpt-5.4",
      detectedAt: now,
    },
  ];

  const server = Bun.serve<{ pathAndQuery: string }>({
    port: 0,
    hostname: "127.0.0.1",
    websocket: {
      open(ws) {
        sockets.add(ws);
        wsUrls.push(ws.data.pathAndQuery);
      },
      message(ws, message) {
        try {
          const parsed = JSON.parse(String(message)) as { type?: string };
          if (parsed.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
          }
        } catch {
          // ignore
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeadersFor(req) });
      }
      if (url.pathname === "/ws") {
        const upgraded = srv.upgrade(req, {
          data: { pathAndQuery: `${url.pathname}${url.search}` },
        });
        if (upgraded) return undefined as unknown as Response;
        return new Response("Upgrade failed", { status: 400 });
      }

      const projectId =
        req.headers.get("x-mangosteen-project") ||
        url.searchParams.get("project") ||
        activeProjectId;

      if (url.pathname === "/api/auth/status") {
        return jsonResponse(req, { required: false, authenticated: true });
      }

      if (url.pathname === "/api/hub/automations" || url.pathname.startsWith("/api/hub/automations/")) {
        if (!spec.automations) {
          return jsonResponse(
            req,
            { error: { code: "not_found", message: `未知接口: ${req.method} ${url.pathname}` } },
            404,
          );
        }
        return handleAutomationApi(req, url.pathname, spec.automations).then((response) => {
          for (const [name, value] of Object.entries(corsHeadersFor(req))) response.headers.set(name, value);
          return response;
        });
      }

      if (url.pathname === "/api/hub/state") {
        return jsonResponse(req, {
          hubMode: true,
          runtimeId: spec.runtimeId,
          scope: url.searchParams.get("scope") || "local",
          capabilities: spec.automations ? ["scope-local", "automations"] : ["scope-local"],
          activeProjectId,
          generalWorkspace: {
            id: GENERAL_WORKSPACE_ID,
            kind: "general",
            name: "通用会话",
            openCount: (summariesByProject.get(GENERAL_WORKSPACE_ID) ?? []).length,
            attentionCount: 0,
            runningCount: 0,
            openTasks: summariesByProject.get(GENERAL_WORKSPACE_ID) ?? [],
          },
          nodes: [
            {
              id: "local",
              name: spec.deviceName,
              online: true,
              runtimeId: spec.runtimeId,
              isLocal: true,
              lastSeenAt: Date.now(),
              connectedAt: now,
              projectCount: spec.projects.length,
              harnesses,
              activeCooldowns: [],
              poolCooldowns: {},
            },
          ],
          projects: spec.projects.map((p) => {
            const list = summariesByProject.get(p.id) ?? [];
            return {
              id: p.id,
              name: p.name,
              root: p.root,
              initialized: true,
              isGitRepo: p.isGitRepo ?? true,
              openCount: list.length,
              attentionCount: 0,
              runningCount: 0,
              openTasks: list,
              nodeId: "local",
              nodeName: spec.deviceName,
              nodeOnline: true,
              runtimeId: spec.runtimeId,
            };
          }),
          harnesses,
          outputLanguage: "zh-CN",
          activeRuns: [],
          pendingElicitations: [],
          cooldownCount: 0,
        });
      }

      if (url.pathname === "/api/hub/attention") {
        return jsonResponse(req, {
          tasks: [],
          elicitations: [],
          generatedAt: Date.now(),
        });
      }

      if (url.pathname === "/api/hub/version") {
        return jsonResponse(req, {
          version: "1.2.0",
          commit: "test001",
          installMode: "source",
          runtimeId: spec.runtimeId,
        });
      }

      if (url.pathname === "/api/hub/feishu") {
        return jsonResponse(req, {
          enabled: false,
          state: "disabled",
          appId: "",
          openId: "",
          defaultProjectId: GENERAL_WORKSPACE_ID,
          hasAppSecret: false,
          focusBindings: [],
        });
      }

      if (url.pathname === "/api/hub/mcp" || url.pathname === "/api/project/mcp") {
        return jsonResponse(req, { ok: true, servers: [], globalServers: [] });
      }

      if (url.pathname === "/api/hub/acp-agents") {
        return jsonResponse(req, { ok: true, configPath: "", agents: [] });
      }

      if (url.pathname === "/api/fs/browse") {
        const baseRoot = spec.projects[0]?.root ?? "/home/dev/code";
        return jsonResponse(req, {
          currentPath: url.searchParams.get("path") || baseRoot,
          parentPath: "/home/dev",
          isGitRepo: false,
          mangosteenInitialized: false,
          entries: [],
        });
      }

      const activateMatch = url.pathname.match(/^\/api\/hub\/projects\/([^/]+)\/activate$/);
      if (activateMatch && req.method === "POST") {
        activeProjectId = decodeURIComponent(activateMatch[1]!);
        return jsonResponse(req, { activeProjectId });
      }

      if (url.pathname === "/api/project") {
        const proj = spec.projects.find((p) => p.id === projectId) ?? spec.projects[0];
        return jsonResponse(req, {
          initialized: true,
          root: proj?.root ?? "/tmp",
          workspaceKind: projectId === GENERAL_WORKSPACE_ID ? "general" : "repo",
          project: proj
            ? {
                schemaVersion: 1,
                id: proj.id,
                name: proj.name,
                root: proj.root,
                privacyMode: "private",
                outputLanguage: "zh-CN",
                worktree: { enabled: true, baseBranch: proj.defaultBranch ?? "main" },
                checks: { commands: [] },
              }
            : null,
          currentBranch: proj?.defaultBranch ?? "main",
          defaultBranch: proj?.defaultBranch ?? "main",
          skills: [],
          activeRuns: [],
          pendingElicitations: [],
        });
      }

      if (url.pathname === "/api/project/branches") {
        return jsonResponse(req, {
          current: "main",
          defaultBranch: "main",
          local: [{ name: "main", current: true }],
          remote: [],
        });
      }

      if (url.pathname === "/api/worktrees/overlaps") {
        return jsonResponse(req, { overlaps: {} });
      }

      if (url.pathname === "/api/tasks" && req.method === "GET") {
        const items = summariesByProject.get(projectId ?? "") ?? [];
        return jsonResponse(req, { items });
      }

      if (url.pathname === "/api/tasks/import-promoted" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          title?: string;
          planMarkdown?: string | null;
          compactedSummary?: string | null;
          systemNotice?: string | null;
        };
        const targetProj = spec.projects.find((p) => p.id === projectId) ?? spec.projects[0];
        const targetPid = targetProj?.id ?? projectId ?? "demo";
        const newId = `task-prom${Math.floor(Math.random() * 9000 + 1000)}`;
        const detail = buildTaskDetail(
          {
            id: newId,
            title: body.title || "转入任务",
            branch: `feat/${newId}`,
            baseBranch: targetProj?.defaultBranch ?? "main",
            userPrompt: "已从跨设备通用对话转入",
            assistantReply: body.systemNotice || "已继承通用对话上下文",
            diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
          },
          targetProj?.root ?? "/tmp",
          Date.now(),
        );
        detail.planMarkdown = body.planMarkdown ?? null;
        detail.state.compactedSummary = body.compactedSummary ?? undefined;
        if (body.systemNotice) {
          detail.state.messages = [
            {
              id: `${newId}-sys`,
              role: "system",
              text: body.systemNotice,
              at: Date.now(),
            },
          ];
        }
        const taskMap = detailsByProject.get(targetPid) ?? new Map<string, TaskDetail>();
        taskMap.set(newId, detail);
        detailsByProject.set(targetPid, taskMap);
        const list = summariesByProject.get(targetPid) ?? [];
        list.unshift(buildTaskSummary(detail));
        summariesByProject.set(targetPid, list);
        return jsonResponse(
          req,
          {
            detail,
            copiedPlan: Boolean(body.planMarkdown),
            copiedAttachmentsCount: 0,
            hasSummary: Boolean(body.compactedSummary),
            dispatch: null,
          },
          201,
        );
      }

      const promoteBundleMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/promote-bundle$/);
      if (promoteBundleMatch && req.method === "POST") {
        const taskId = decodeURIComponent(promoteBundleMatch[1]!);
        const body = (await req.json().catch(() => ({}))) as { title?: string };
        const detail = detailsByProject.get(GENERAL_WORKSPACE_ID)?.get(taskId);
        if (!detail) {
          return jsonResponse(req, { error: { code: "not_found", message: "Task not found" } }, 404);
        }
        return jsonResponse(req, {
          title: body.title || detail.state.title,
          planMarkdown: detail.planMarkdown ?? null,
          compactedSummary: `Inherited from general conversation "${detail.state.title}"`,
          handoffMarkdown: `# Handoff\n${detail.state.title}`,
          systemNotice: `已从通用会话「${detail.state.title}」转入本项目（讨论交接摘要）。`,
          skippedAttachmentsCount: 0,
          attachments: [],
        });
      }

      const recordPromotionMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/record-promotion$/);
      if (recordPromotionMatch && req.method === "POST") {
        const taskId = decodeURIComponent(recordPromotionMatch[1]!);
        const body = (await req.json().catch(() => ({}))) as {
          profileId?: string;
          projectId?: string;
          projectName?: string;
          targetTaskId?: string;
          targetTaskTitle?: string;
          closeSource?: boolean;
        };
        const detail = detailsByProject.get(GENERAL_WORKSPACE_ID)?.get(taskId);
        if (detail) {
          detail.state.promotedTo = [
            ...(detail.state.promotedTo ?? []),
            {
              profileId: body.profileId,
              projectId: body.projectId || "project",
              projectName: body.projectName || body.projectId || "project",
              taskId: body.targetTaskId || "task-promoted",
              taskTitle: body.targetTaskTitle || "转入任务",
              promotedAt: Date.now(),
            },
          ];
          if (body.closeSource !== false) {
            detail.state.status = "closed";
          }
        }
        return jsonResponse(req, { sourceClosed: body.closeSource !== false });
      }

      const diffMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
      if (diffMatch) {
        const taskId = decodeURIComponent(diffMatch[1]!);
        const detail = detailsByProject.get(projectId ?? "")?.get(taskId);
        return jsonResponse(req, {
          taskId,
          codeRoot: detail?.state.worktree.path ?? "/tmp",
          isWorktree: true,
          branch: detail?.state.worktree.branch ?? "feat/mock",
          baseBranch: detail?.state.worktree.baseBranch ?? "main",
          baseHead: "abc1234",
          diffStats: detail?.diffStats ?? { filesChanged: 0, additions: 0, deletions: 0 },
          suggestedCommitMessage: detail?.state.title ?? "Update",
          observation: {
            files: [],
            patch: "",
            fingerprint: "fp-mock",
            hasOriginRemote: false,
            mainDirty: false,
            aheadCommits: 0,
            behindCommits: 0,
          },
        });
      }

      const scratchMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/scratch$/);
      if (scratchMatch) {
        return jsonResponse(req, { files: [] });
      }

      const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskMatch && req.method === "GET") {
        const taskId = decodeURIComponent(taskMatch[1]!);
        const detail = detailsByProject.get(projectId ?? "")?.get(taskId);
        if (!detail) {
          return jsonResponse(req, { error: { code: "not_found", message: "Task not found" } }, 404);
        }
        return jsonResponse(req, {
          detail,
          activeRun: null,
          preview: { taskId, state: "idle" },
        });
      }

      return jsonResponse(req, { ok: true });
    },
  });

  const port = server.port ?? 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    wsUrls,
    activeWsCount: () => sockets.size,
    broadcast(event) {
      const payload = JSON.stringify(event);
      for (const ws of sockets) {
        try {
          ws.send(payload);
        } catch {
          // ignore closed socket
        }
      }
    },
    stop() {
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      server.stop(true);
    },
  };
}
