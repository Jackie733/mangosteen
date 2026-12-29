import * as os from "node:os";
import { stageUpload } from "../../core/attachments.ts";
import { inspectTaskWorktree } from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import {
  hashIdempotencyRequest,
  IdempotencyStore,
  validateIdempotencyKey,
} from "../../core/idempotency.ts";
import { collectInboxTasks } from "../../core/inbox_triage.ts";
import {
  assertMobileClientAuthorized,
  isProjectAllowedForMobileClient,
  readMobileConfig,
  writeMobileConfig,
  type MobileBarkCategories,
  type MobileClientRecord,
} from "../../core/mobile_auth.ts";
import {
  GENERAL_WORKSPACE_ID,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type ElicitationResponsePayload,
} from "../../core/types.ts";
import type { HubExecutor } from "../../hub/executor.ts";
import { readHubConfig } from "../../hub/registry.ts";
import type { RuntimeEventBus } from "../event_bus.ts";
import { httpStatusForError } from "../project_api/shared.ts";

export interface MobileRpcRequest {
  reqId: string;
  method: string;
  path: string;
  idempotencyKey?: string;
  body?: unknown;
}

export interface MobileRpcResponse {
  reqId: string;
  status: number;
  body: unknown;
  replayed?: boolean;
}

export interface MobileRouterDeps {
  runtimeId: string;
  instanceNonce: string;
  hubDir: string;
  executor: HubExecutor;
  eventBus: RuntimeEventBus;
  idempotencyStore: IdempotencyStore;
  /** Delegates standard Hub/Project API routes with fail-closed `isLocal: false`. */
  handleHubApi: (req: Request, url: URL, reqCtx?: { isLocal?: boolean }) => Promise<Response>;
  /** Resolves a local projectId back to its canonical root path for precondition checks. */
  resolveLocalProjectRoot: (projectId: string) => string | null;
}

const FORBIDDEN_PREFIXES = [
  "/v1/hub/acp-agents",
  "/v1/hub/mcp",
  "/v1/hub/nodes",
  "/v1/hub/restart",
  "/v1/hub/upgrade",
  "/v1/fs/",
  "/api/hub/acp-agents",
  "/api/hub/mcp",
  "/api/hub/nodes",
  "/api/hub/restart",
  "/api/hub/upgrade",
  "/api/fs/",
];

function isForbiddenMobilePath(pathname: string): boolean {
  if (FORBIDDEN_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))) {
    return true;
  }
  if (/\/terminals(?:\/|$)/.test(pathname) || pathname === "/ws/terminal") {
    return true;
  }
  if (pathname.startsWith("/v1/nodes/") || pathname.startsWith("/api/nodes/")) {
    return true;
  }
  return false;
}

async function parseResponseBody(res: Response): Promise<unknown> {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    contentType: ct || "application/octet-stream",
    dataB64: buf.toString("base64"),
  };
}

/**
 * Versioned, capability-gated `/api/mobile/v1` RPC router running exclusively inside
 * Noise-authenticated mobile sessions. Reuses existing core/hub handlers with `isLocal: false`,
 * enforces per-device project allowlists, mandatory write `Idempotency-Key`, and strict
 * exclusion of local admin & interactive shell surfaces.
 */
export class MobileV1Router {
  private readonly deps: MobileRouterDeps;

  constructor(deps: MobileRouterDeps) {
    this.deps = deps;
  }

  async dispatch(client: MobileClientRecord, req: MobileRpcRequest): Promise<MobileRpcResponse> {
    try {
      return await this.dispatchInner(client, req);
    } catch (err) {
      if (err instanceof MangosteenError) {
        return {
          reqId: req.reqId,
          status: httpStatusForError(err),
          body: { error: err.toJSON() },
        };
      }
      return {
        reqId: req.reqId,
        status: 500,
        body: {
          error: {
            code: "execution_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        },
      };
    }
  }

  private async delegateLocalApi(
    method: string,
    internalPathWithQuery: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL(internalPathWithQuery, "http://127.0.0.1");
    const headers = new Headers();
    let encodedBody: string | undefined;
    if (body !== undefined && method !== "GET" && method !== "HEAD") {
      headers.set("Content-Type", "application/json; charset=utf-8");
      encodedBody = JSON.stringify(body);
    }
    const syntheticReq = new Request(url.toString(), {
      method,
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
    });
    const res = await this.deps.handleHubApi(syntheticReq, url, { isLocal: false });
    return {
      status: res.status,
      body: await parseResponseBody(res),
    };
  }

  private async executeWithIdempotency(
    client: MobileClientRecord,
    req: MobileRpcRequest,
    executorFn: () => Promise<{ status: number; body: unknown }>,
  ): Promise<MobileRpcResponse> {
    const key = validateIdempotencyKey(req.idempotencyKey);
    const requestHash = hashIdempotencyRequest(req.method, req.path, req.body);
    const gate = this.deps.idempotencyStore.begin(client.id, key, requestHash);
    if (gate.kind === "replay") {
      return {
        reqId: req.reqId,
        status: gate.status,
        body: gate.body,
        replayed: true,
      };
    }
    if (gate.kind === "in_progress") {
      throw new MangosteenError("conflict", "相同 Idempotency-Key 的请求正在执行中，请稍候查询状态", {
        reason: "idempotency_in_progress",
      });
    }
    if (gate.kind === "payload_mismatch") {
      throw new MangosteenError("conflict", "相同 Idempotency-Key 不能用于不同请求参数", {
        reason: "idempotency_payload_mismatch",
      });
    }

    try {
      const result = await executorFn();
      if (result.status >= 400 && result.status < 500 && result.status !== 409) {
        // Client validation/auth errors release the in-progress slot so corrected requests can proceed.
        this.deps.idempotencyStore.abort(client.id, key);
      } else {
        this.deps.idempotencyStore.complete(client.id, key, result.status, result.body);
      }
      return {
        reqId: req.reqId,
        status: result.status,
        body: result.body,
      };
    } catch (err) {
      if (err instanceof MangosteenError) {
        const status = httpStatusForError(err);
        if (status >= 400 && status < 500 && status !== 409) {
          this.deps.idempotencyStore.abort(client.id, key);
        } else {
          this.deps.idempotencyStore.complete(client.id, key, status, { error: err.toJSON() });
        }
      } else {
        this.deps.idempotencyStore.abort(client.id, key);
      }
      throw err;
    }
  }

  private async dispatchInner(client: MobileClientRecord, req: MobileRpcRequest): Promise<MobileRpcResponse> {
    const method = req.method.toUpperCase();
    const parsedUrl = new URL(req.path, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (isForbiddenMobilePath(pathname)) {
      assertMobileClientAuthorized(client, pathname.includes("terminal") ? "terminal" : "admin");
    }

    // 1. Mobile Snapshot (filtered strictly by per-device project allowlist + local scope)
    if (method === "GET" && pathname === "/v1/snapshot") {
      assertMobileClientAuthorized(client, "read");
      const raw = await this.delegateLocalApi("GET", "/api/hub/state?scope=local");
      if (raw.status !== 200 || !raw.body || typeof raw.body !== "object") {
        return { reqId: req.reqId, status: raw.status, body: raw.body };
      }
      const state = raw.body as Record<string, unknown>;
      const allProjects = Array.isArray(state.projects)
        ? (state.projects as Array<Record<string, unknown>>)
        : [];
      const allowedProjects = allProjects.filter(
        (p) => typeof p.id === "string" && isProjectAllowedForMobileClient(client, p.id),
      );
      const allowedSet = new Set(allowedProjects.map((p) => String(p.id)));
      const includeGeneral = isProjectAllowedForMobileClient(client, GENERAL_WORKSPACE_ID);
      if (includeGeneral) allowedSet.add(GENERAL_WORKSPACE_ID);

      const generalWorkspace = includeGeneral ? (state.generalWorkspace ?? null) : null;
      const activeRuns = Array.isArray(state.activeRuns)
        ? (state.activeRuns as Array<Record<string, unknown>>).filter(
            (r) => typeof r.projectId === "string" && allowedSet.has(r.projectId),
          )
        : [];
      const pendingElicitations = Array.isArray(state.pendingElicitations)
        ? (state.pendingElicitations as Array<Record<string, unknown>>).filter(
            (e) => typeof e.projectId === "string" && allowedSet.has(e.projectId),
          )
        : [];

      const inbox = collectInboxTasks(
        {
          generalWorkspace: generalWorkspace as Parameters<typeof collectInboxTasks>[0] extends infer T
            ? T extends { generalWorkspace?: infer G }
              ? G
              : never
            : never,
          projects: allowedProjects as unknown as NonNullable<Parameters<typeof collectInboxTasks>[0]>["projects"],
          activeRuns: activeRuns as unknown as NonNullable<Parameters<typeof collectInboxTasks>[0]>["activeRuns"],
          pendingElicitations: pendingElicitations as unknown as NonNullable<
            Parameters<typeof collectInboxTasks>[0]
          >["pendingElicitations"],
        },
        {},
        [],
      );

      return {
        reqId: req.reqId,
        status: 200,
        body: {
          protocolVersion: 1,
          runtimeId: this.deps.runtimeId,
          instanceNonce: this.deps.instanceNonce,
          currentSeq: this.deps.eventBus.getCurrentSeq(),
          hostName: os.hostname() || "Mangosteen",
          client: {
            id: client.id,
            name: client.name,
            policy: client.policy,
          },
          generalWorkspace,
          projects: allowedProjects,
          inbox,
          harnesses: state.harnesses ?? [],
          activeRuns,
          pendingElicitations,
          activeCooldowns: state.activeCooldowns ?? [],
          poolCooldowns: state.poolCooldowns ?? {},
        },
      };
    }

    // 2. Idempotency Receipt Lookup (check unknown write state after disconnect without resending)
    const idempMatch = /^\/v1\/idempotency\/([A-Za-z0-9._:-]{8,128})$/.exec(pathname);
    if (method === "GET" && idempMatch) {
      assertMobileClientAuthorized(client, "read");
      const receipt = this.deps.idempotencyStore.lookup(client.id, idempMatch[1]!);
      return {
        reqId: req.reqId,
        status: 200,
        body: receipt
          ? {
              found: true,
              state: receipt.state,
              status: receipt.status ?? null,
              body: receipt.body ?? null,
              createdAt: receipt.createdAt,
              completedAt: receipt.completedAt ?? null,
            }
          : { found: false },
      };
    }

    // 2.5 Notification Preferences (exposes ONLY category toggles, never Bark keys or secrets)
    if (pathname === "/v1/notifications/preferences") {
      assertMobileClientAuthorized(client, "read");
      if (method === "GET") {
        const cfg = readMobileConfig(this.deps.hubDir);
        const categories: MobileBarkCategories = cfg.bark?.categories ?? {
          approval: true,
          failure: true,
          finished: false,
        };
        return {
          reqId: req.reqId,
          status: 200,
          body: {
            barkConfigured: Boolean(cfg.bark?.enabled),
            barkEncrypted: Boolean(cfg.bark?.encryptionKeyB64),
            categories,
          },
        };
      }
      if (method === "PUT") {
        const cfg = readMobileConfig(this.deps.hubDir);
        if (!cfg.bark) {
          throw new MangosteenError("invalid_transition", "电脑端尚未配置 Bark 推送服务，请先运行 mgs mobile bark set");
        }
        const bodyObj =
          req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? (req.body as Partial<MobileBarkCategories>)
            : {};
        const prev = cfg.bark.categories ?? { approval: true, failure: true, finished: false };
        const nextCategories: MobileBarkCategories = {
          approval: typeof bodyObj.approval === "boolean" ? bodyObj.approval : prev.approval,
          failure: typeof bodyObj.failure === "boolean" ? bodyObj.failure : prev.failure,
          finished: typeof bodyObj.finished === "boolean" ? bodyObj.finished : prev.finished,
        };
        await writeMobileConfig(
          {
            bark: {
              ...cfg.bark,
              categories: nextCategories,
            },
          },
          this.deps.hubDir,
        );
        return {
          reqId: req.reqId,
          status: 200,
          body: {
            barkConfigured: cfg.bark.enabled,
            barkEncrypted: Boolean(cfg.bark.encryptionKeyB64),
            categories: nextCategories,
          },
        };
      }
    }

    // 2.6 Staged Attachment Upload over Noise E2EE JSON (base64 encoded files)
    if (method === "POST" && pathname === "/v1/uploads") {
      assertMobileClientAuthorized(client, "chat");
      const bodyObj =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? (req.body as { files?: Array<{ name?: string; dataB64?: string }> })
          : {};
      const rawFiles = Array.isArray(bodyObj.files) ? bodyObj.files : [];
      if (rawFiles.length === 0) {
        throw new MangosteenError("invalid_input", "请选择至少一个附件文件");
      }
      let totalBytes = 0;
      const inputs = rawFiles.map((item) => {
        const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim() : "attachment.bin";
        const dataB64 = typeof item?.dataB64 === "string" ? item.dataB64 : "";
        const bytes = Buffer.from(dataB64, "base64");
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
          throw new MangosteenError(
            "payload_too_large",
            `附件总大小超过 ${Math.round(MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024))} MB 上限`,
          );
        }
        return { name, bytes };
      });
      const attachments = stageUpload(inputs);
      return {
        reqId: req.reqId,
        status: 201,
        body: { attachments },
      };
    }

    // 3. Elicitation Status Lookup (supports screen #24 "Already resolved on desktop")
    const elicitStatusMatch = /^\/v1\/elicitations\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (method === "GET" && elicitStatusMatch) {
      assertMobileClientAuthorized(client, "read");
      const lookup = this.deps.executor.getElicitationStatus(elicitStatusMatch[1]!);
      if (lookup.status === "not_found") {
        return { reqId: req.reqId, status: 200, body: { status: "not_found" } };
      }
      const root = lookup.status === "pending" ? lookup.item.root : lookup.resolved.root;
      const cfg = readHubConfig();
      const matchedProj = cfg.projects.find((p) => p.root === root);
      const pid = matchedProj?.id ?? GENERAL_WORKSPACE_ID;
      if (!isProjectAllowedForMobileClient(client, pid)) {
        throw new MangosteenError("forbidden", "当前移动设备未被授权查看该交互请求");
      }
      return {
        reqId: req.reqId,
        status: 200,
        body:
          lookup.status === "pending"
            ? { status: "pending", projectId: pid, item: lookup.item }
            : { status: "resolved", projectId: pid, resolved: lookup.resolved },
      };
    }

    // 4. Resolve Live Elicitation (with mandatory idempotency + mobile resolvedBy attribution)
    const elicitRespondMatch = /^\/v1\/runs\/([A-Za-z0-9._-]+)\/elicitations\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (method === "POST" && elicitRespondMatch) {
      const runId = elicitRespondMatch[1]!;
      const elicitationId = elicitRespondMatch[2]!;
      const lookup = this.deps.executor.getElicitationStatus(elicitationId);
      const root =
        lookup.status === "pending"
          ? lookup.item.root
          : lookup.status === "resolved"
            ? lookup.resolved.root
            : null;
      const cfg = readHubConfig();
      const pid = root ? (cfg.projects.find((p) => p.root === root)?.id ?? GENERAL_WORKSPACE_ID) : null;
      assertMobileClientAuthorized(client, "elicit", pid);

      return this.executeWithIdempotency(client, req, async () => {
        const payload = (req.body && typeof req.body === "object" ? req.body : {}) as ElicitationResponsePayload;
        if (payload.action !== "accept" && payload.action !== "decline" && payload.action !== "cancel") {
          throw new MangosteenError("invalid_input", `无效的提问响应动作: ${String(payload.action)}`);
        }
        const resolved = this.deps.executor.resolveElicitation(
          runId,
          elicitationId,
          payload,
          `mobile:${client.id}`,
        );
        return { status: 200, body: resolved };
      });
    }

    // 5. Project-Scoped Routes: /v1/projects/:projectId/...
    const projMatch = /^\/v1\/projects\/([^/]+)(\/.*)$/.exec(pathname);
    if (projMatch) {
      const projectId = decodeURIComponent(projMatch[1]!);
      const subPath = projMatch[2]!;
      if (projectId.includes("::")) {
        throw new MangosteenError("capability_unsupported", "移动端接口仅访问当前设备的本机项目，不支持二跳代理");
      }

      const qs = new URLSearchParams(parsedUrl.search);
      qs.set("project", projectId);
      const withProject = (apiPath: string) => `${apiPath}?${qs.toString()}`;

      // Read-only project endpoints
      if (method === "GET" && subPath === "/tasks") {
        assertMobileClientAuthorized(client, "read", projectId);
        const res = await this.delegateLocalApi("GET", withProject("/api/tasks"));
        return { reqId: req.reqId, ...res };
      }
      if (method === "GET" && subPath === "/branches") {
        assertMobileClientAuthorized(client, "read", projectId);
        const res = await this.delegateLocalApi("GET", withProject("/api/project/branches"));
        return { reqId: req.reqId, ...res };
      }
      if (method === "GET" && subPath === "/overlaps") {
        assertMobileClientAuthorized(client, "read", projectId);
        const res = await this.delegateLocalApi("GET", withProject("/api/worktrees/overlaps"));
        return { reqId: req.reqId, ...res };
      }

      // Create task (chat + idempotent)
      if (method === "POST" && subPath === "/tasks") {
        assertMobileClientAuthorized(client, "chat", projectId);
        return this.executeWithIdempotency(client, req, () =>
          this.delegateLocalApi("POST", withProject("/api/tasks"), req.body),
        );
      }

      // Task sub-routes: /tasks/:taskId[/...]
      const taskMatch = /^\/tasks\/(task-[a-z0-9]{6,24})(?:\/(.*))?$/.exec(subPath);
      if (taskMatch) {
        const taskId = taskMatch[1]!;
        const taskSub = taskMatch[2] ?? "";
        const apiBase = `/api/tasks/${taskId}${taskSub ? `/${taskSub}` : ""}`;

        // Pure reads
        if (
          method === "GET" &&
          (taskSub === "" ||
            taskSub === "diff" ||
            taskSub === "diff/file" ||
            taskSub === "plan" ||
            taskSub === "files" ||
            taskSub === "repo-file" ||
            taskSub === "scratch-files" ||
            taskSub === "scratch-files/content" ||
            taskSub === "preview" ||
            taskSub === "handoff/preview" ||
            /^checks\/[A-Za-z0-9._-]+\/log$/.test(taskSub) ||
            /^runs\/[A-Za-z0-9._-]+\/(log|trace|context)$/.test(taskSub) ||
            /^attachments\/[A-Za-z0-9._-]+$/.test(taskSub))
        ) {
          assertMobileClientAuthorized(client, "read", projectId);
          const res = await this.delegateLocalApi("GET", withProject(apiBase));
          return { reqId: req.reqId, ...res };
        }

        // Delivery routes (require explicit `canDeliver`, optional `expectedCodeTreeHash` precondition, and idempotency)
        if (
          method === "POST" &&
          (taskSub === "deliver/pr" ||
            taskSub === "deliver/merge" ||
            taskSub === "deliver/commit" ||
            taskSub === "deliver/push" ||
            taskSub === "deliver/sync-pr")
        ) {
          assertMobileClientAuthorized(client, "deliver", projectId);
          return this.executeWithIdempotency(client, req, async () => {
            const bodyObj =
              req.body && typeof req.body === "object" && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : {};
            if (typeof bodyObj.expectedCodeTreeHash === "string" && bodyObj.expectedCodeTreeHash.trim()) {
              const root = this.deps.resolveLocalProjectRoot(projectId);
              if (root) {
                const insp = await inspectTaskWorktree(root, taskId, { syncIndex: false }).catch(() => null);
                if (insp?.codeTreeHash && insp.codeTreeHash !== bodyObj.expectedCodeTreeHash.trim()) {
                  throw new MangosteenError(
                    "revision_conflict",
                    "工作区代码快照已发生变化，请刷新 Diff 与检查结果后再确认交付",
                    {
                      expectedCodeTreeHash: bodyObj.expectedCodeTreeHash.trim(),
                      currentCodeTreeHash: insp.codeTreeHash,
                    },
                  );
                }
              }
            }
            return this.delegateLocalApi("POST", withProject(apiBase), req.body);
          });
        }

        // Delivery summary suggestion (read-like AI prefill, requires read + deliver or chat)
        if (method === "POST" && taskSub === "deliver/suggest") {
          assertMobileClientAuthorized(client, "read", projectId);
          const res = await this.delegateLocalApi("POST", withProject(apiBase), req.body);
          return { reqId: req.reqId, ...res };
        }

        // Chat / task mutation routes requiring idempotency
        if (
          method === "POST" &&
          (taskSub === "turns" ||
            taskSub === "consult" ||
            taskSub === "checks" ||
            taskSub === "handoff" ||
            taskSub === "promote" ||
            taskSub === "retry" ||
            taskSub === "close" ||
            taskSub === "reopen" ||
            /^queue\/[A-Za-z0-9._-]+\/steer$/.test(taskSub))
        ) {
          assertMobileClientAuthorized(client, "chat", projectId);
          if (taskSub === "promote") {
            const targetPid =
              req.body && typeof req.body === "object"
                ? (req.body as { targetProjectId?: unknown }).targetProjectId
                : null;
            if (typeof targetPid === "string" && targetPid.trim()) {
              assertMobileClientAuthorized(client, "chat", targetPid.trim());
            }
          }
          return this.executeWithIdempotency(client, req, () =>
            this.delegateLocalApi("POST", withProject(apiBase), req.body),
          );
        }

        // Non-idempotent-key lightweight controls (stop, queue edit/remove/clear, plan save, review finding waive, meta patch)
        if (
          (method === "POST" && (taskSub === "stop" || taskSub === "attention/dismiss" || taskSub === "queue/drain")) ||
          (method === "PATCH" &&
            (taskSub === "" || taskSub === "review-findings" || /^queue\/[A-Za-z0-9._-]+$/.test(taskSub))) ||
          (method === "PUT" && taskSub === "plan") ||
          (method === "DELETE" &&
            (taskSub === "plan" || taskSub === "queue" || /^queue\/[A-Za-z0-9._-]+$/.test(taskSub)))
        ) {
          assertMobileClientAuthorized(client, "chat", projectId);
          const res = await this.delegateLocalApi(method, withProject(apiBase), req.body);
          return { reqId: req.reqId, ...res };
        }
      }
    }

    throw new MangosteenError("not_found", `未知移动端接口: ${method} ${pathname}`);
  }
}
