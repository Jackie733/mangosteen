import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../core/errors.ts";
import { IdempotencyStore, MOBILE_IDEMPOTENCY_FILENAME } from "../../core/idempotency.ts";
import {
  computeRelayMailboxId,
  ensureMobileIdentity,
  listPairedMobileClients,
  PairingInviteStore,
  readMobileConfig,
  revokePairedMobileClient,
  updatePairedMobileClientPolicy,
  writeMobileConfig,
  type MobileBarkConfig,
  type MobileClientPolicy,
} from "../../core/mobile_auth.ts";
import { GENERAL_WORKSPACE_ID } from "../../core/types.ts";
import type { HubExecutor } from "../../hub/executor.ts";
import { readHubConfig } from "../../hub/registry.ts";
import type { RuntimeEventBus } from "../event_bus.ts";
import { jsonResponse, readBody } from "../project_api/shared.ts";
import { MobileBarkDispatcher, type MobilePushCategory } from "./mobile_bark.ts";
import { startMobileBonjourPublisher, type MobileBonjourHandle } from "./mobile_bonjour.ts";
import { MobileChannelManager } from "./mobile_channel.ts";
import { MobileRelayClient } from "./mobile_relay_client.ts";
import { MobileV1Router } from "./mobile_router.ts";

export interface MobileSubsystemDeps {
  runtimeId: string;
  instanceNonce: string;
  hubDir: string;
  hubMode: boolean;
  defaultRoot: string;
  executor: HubExecutor;
  eventBus: RuntimeEventBus;
  handleHubApi: (req: Request, url: URL, reqCtx?: { isLocal?: boolean }) => Promise<Response>;
  getLanAddressHint: () => string | null;
  broadcastUi: (event: Record<string, unknown>) => void;
  barkFetchImpl?: typeof fetch;
}

export interface MobileSubsystem {
  readonly channels: MobileChannelManager;
  readonly inviteStore: PairingInviteStore;
  readonly bark: MobileBarkDispatcher;
  handleAdminApi(req: Request, url: URL, opts: { isLocal: boolean }): Promise<Response | null>;
  notifyAttention(event: {
    category: MobilePushCategory;
    projectId?: string | null;
    taskId: string;
    elicitationId?: string | null;
  }): void;
  reloadRelay(): void;
  startBonjour(port: number): void;
  getStatus(): Record<string, unknown>;
  stop(): void;
}

export function createMobileSubsystem(deps: MobileSubsystemDeps): MobileSubsystem {
  const identity = ensureMobileIdentity(deps.hubDir);
  const inviteStore = new PairingInviteStore();
  const idempotencyStore = new IdempotencyStore({
    persistPath: path.join(deps.hubDir, MOBILE_IDEMPOTENCY_FILENAME),
  });
  const bark = new MobileBarkDispatcher({ fetchImpl: deps.barkFetchImpl });

  const resolveLocalProjectRoot = (projectId: string): string | null => {
    if (!deps.hubMode) return deps.defaultRoot;
    if (projectId === GENERAL_WORKSPACE_ID) return null;
    return readHubConfig().projects.find((p) => p.id === projectId)?.root ?? null;
  };

  const router = new MobileV1Router({
    runtimeId: deps.runtimeId,
    instanceNonce: deps.instanceNonce,
    hubDir: deps.hubDir,
    executor: deps.executor,
    eventBus: deps.eventBus,
    idempotencyStore,
    handleHubApi: deps.handleHubApi,
    resolveLocalProjectRoot,
  });

  const channels = new MobileChannelManager({
    runtimeId: deps.runtimeId,
    instanceNonce: deps.instanceNonce,
    hubDir: deps.hubDir,
    identity,
    inviteStore,
    router,
    eventBus: deps.eventBus,
    onPairingUpdate: () => {
      deps.broadcastUi({ type: "hub.updated", reason: "mobile.pairing_updated", at: Date.now() });
    },
  });

  let relayClient: MobileRelayClient | null = null;
  let bonjourHandle: MobileBonjourHandle | null = null;
  let boundLanPort = 0;
  let stopped = false;

  const stopRelay = () => {
    if (relayClient) {
      relayClient.stop();
      relayClient = null;
    }
  };

  const stopBonjour = () => {
    if (bonjourHandle) {
      bonjourHandle.stop();
      bonjourHandle = null;
    }
  };

  const startBonjour = (port: number) => {
    boundLanPort = port;
    stopBonjour();
    if (stopped || process.env.MANGOSTEEN_DISABLE_BONJOUR === "1" || process.env.NODE_ENV === "test") return;
    const cfg = readMobileConfig(deps.hubDir);
    bonjourHandle = startMobileBonjourPublisher({
      runtimeId: deps.runtimeId,
      port,
      enabled: cfg.lanEnabled !== false,
    });
  };

  const reloadRelay = () => {
    stopRelay();
    if (stopped) return;
    const cfg = readMobileConfig(deps.hubDir);
    if (!cfg.relayUrl) return;
    relayClient = new MobileRelayClient({
      relayUrl: cfg.relayUrl,
      relayToken: cfg.relayToken,
      runtimeId: deps.runtimeId,
      runtimePublicKeyB64: identity.publicKeyB64,
      channelManager: channels,
      onStatusChange: () => {
        deps.broadcastUi({ type: "hub.updated", reason: "mobile.relay_updated", at: Date.now() });
      },
    });
    relayClient.start();
  };

  reloadRelay();

  const getStatus = () => {
    const cfg = readMobileConfig(deps.hubDir);
    const clients = listPairedMobileClients(deps.hubDir);
    const relayState = relayClient?.getStatus() ?? {
      status: "disabled",
      mailboxId: computeRelayMailboxId(deps.runtimeId, identity.publicKeyB64),
      relayUrl: cfg.relayUrl ?? null,
      error: null,
    };
    return {
      runtimeId: deps.runtimeId,
      hostName: os.hostname() || "Mangosteen",
      publicKeyB64: identity.publicKeyB64,
      fingerprint: identity.fingerprint,
      mailboxId: computeRelayMailboxId(deps.runtimeId, identity.publicKeyB64),
      lanEnabled: cfg.lanEnabled !== false,
      lanAddress: deps.getLanAddressHint(),
      relay: {
        configured: Boolean(cfg.relayUrl),
        url: cfg.relayUrl ?? null,
        hasToken: Boolean(cfg.relayToken),
        status: relayState.status,
        error: relayState.error,
      },
      bark: cfg.bark
        ? {
            enabled: cfg.bark.enabled,
            serverUrl: cfg.bark.serverUrl,
            hasDeviceKey: Boolean(cfg.bark.deviceKey),
            encrypted: Boolean(cfg.bark.encryptionKeyB64),
            categories: cfg.bark.categories ?? { approval: true, failure: true, finished: false },
          }
        : { enabled: false, serverUrl: null, hasDeviceKey: false, encrypted: false },
      activeSessions: channels.getActiveClientSessionCount(),
      clients: clients.map((c) => ({
        ...c,
        activeSessions: channels.getActiveClientSessionCount(c.id),
      })),
      pendingInvites: inviteStore.listInvites(),
    };
  };

  const handleAdminApi = async (
    req: Request,
    url: URL,
    opts: { isLocal: boolean },
  ): Promise<Response | null> => {
    const pathname = url.pathname;
    if (pathname !== "/api/hub/mobile" && !pathname.startsWith("/api/hub/mobile/")) {
      return null;
    }
    if (!opts.isLocal) {
      throw new MangosteenError("forbidden", "仅允许在本机管理移动设备配对与授权");
    }

    const method = req.method.toUpperCase();

    if (method === "GET" && (pathname === "/api/hub/mobile" || pathname === "/api/hub/mobile/status")) {
      return jsonResponse(getStatus());
    }

    if (method === "PUT" && pathname === "/api/hub/mobile/config") {
      const body = await readBody<{
        relayUrl?: string | null;
        relayToken?: string | null;
        lanEnabled?: boolean;
        bark?: MobileBarkConfig | null;
      }>(req);
      await writeMobileConfig(body, deps.hubDir);
      reloadRelay();
      if (boundLanPort > 0) startBonjour(boundLanPort);
      deps.broadcastUi({ type: "hub.updated", reason: "mobile.config_updated", at: Date.now() });
      return jsonResponse(getStatus());
    }

    if (method === "POST" && pathname === "/api/hub/mobile/bark/test") {
      const cfg = readMobileConfig(deps.hubDir);
      const res = await bark.notify(
        cfg.bark,
        {
          category: "approval",
          runtimeId: deps.runtimeId,
          projectId: null,
          taskId: "test-notification",
          elicitationId: null,
        },
        { skipDedup: true },
      );
      return jsonResponse(res, res.sent ? 200 : 502);
    }

    if (method === "POST" && pathname === "/api/hub/mobile/invites") {
      const body = await readBody<{
        policy?: Partial<MobileClientPolicy>;
        ttlMs?: number;
        lanAddress?: string;
      }>(req);
      const cfg = readMobileConfig(deps.hubDir);
      const invite = inviteStore.createInvite({
        runtimeId: deps.runtimeId,
        runtimePublicKeyB64: identity.publicKeyB64,
        relayUrl: cfg.relayUrl,
        lanAddress: body.lanAddress?.trim() || deps.getLanAddressHint(),
        defaultPolicy: body.policy,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
      });
      deps.broadcastUi({ type: "hub.updated", reason: "mobile.invite_created", at: Date.now() });
      return jsonResponse({ invite }, 201);
    }

    const inviteMatch = /^\/api\/hub\/mobile\/invites\/(inv-[a-f0-9]{16})(?:\/(approve|reject))?$/.exec(pathname);
    if (inviteMatch) {
      const inviteId = inviteMatch[1]!;
      const action = inviteMatch[2];
      if (method === "GET" && !action) {
        const invite = inviteStore.getInvite(inviteId);
        if (!invite) throw new MangosteenError("not_found", `未找到配对邀请: ${inviteId}`);
        return jsonResponse({ invite });
      }
      if (method === "POST" && action === "approve") {
        const body = await readBody<{ name?: string; policy?: Partial<MobileClientPolicy> }>(req);
        const client = await inviteStore.approve(inviteId, {
          name: body.name,
          policy: body.policy,
          hubDir: deps.hubDir,
        });
        deps.broadcastUi({ type: "hub.updated", reason: "mobile.client_paired", clientId: client.id, at: Date.now() });
        return jsonResponse({ client, invite: inviteStore.getInvite(inviteId) });
      }
      if (method === "POST" && action === "reject") {
        const body = await readBody<{ reason?: string }>(req);
        const rejected = inviteStore.reject(inviteId, body.reason);
        deps.broadcastUi({ type: "hub.updated", reason: "mobile.invite_rejected", at: Date.now() });
        return jsonResponse({ rejected, invite: inviteStore.getInvite(inviteId) });
      }
    }

    if (method === "GET" && pathname === "/api/hub/mobile/clients") {
      return jsonResponse({
        clients: listPairedMobileClients(deps.hubDir).map((c) => ({
          ...c,
          activeSessions: channels.getActiveClientSessionCount(c.id),
        })),
      });
    }

    const clientMatch = /^\/api\/hub\/mobile\/clients\/(mob-[a-f0-9]{8,24})$/.exec(pathname);
    if (clientMatch) {
      const clientId = clientMatch[1]!;
      if (method === "PATCH") {
        const body = await readBody<{ name?: string; policy?: Partial<MobileClientPolicy> }>(req);
        const client = await updatePairedMobileClientPolicy(clientId, body, deps.hubDir);
        deps.broadcastUi({ type: "hub.updated", reason: "mobile.client_updated", clientId, at: Date.now() });
        return jsonResponse({ client });
      }
      if (method === "DELETE") {
        const result = await revokePairedMobileClient(clientId, deps.hubDir);
        const disconnectedSessions = channels.revokeActiveClient(clientId, "revoked_by_host");
        idempotencyStore.clearClient(clientId);
        deps.broadcastUi({ type: "hub.updated", reason: "mobile.client_revoked", clientId, at: Date.now() });
        return jsonResponse({ ...result, disconnectedSessions });
      }
    }

    throw new MangosteenError("not_found", `未知移动端管理接口: ${method} ${pathname}`);
  };

  const notifyAttention: MobileSubsystem["notifyAttention"] = (event) => {
    if (stopped) return;
    const cfg = readMobileConfig(deps.hubDir);
    if (!cfg.bark?.enabled) return;
    // Do not push Bark notifications if no mobile clients are paired.
    if (listPairedMobileClients(deps.hubDir).length === 0) return;
    void bark.notify(cfg.bark, {
      category: event.category,
      runtimeId: deps.runtimeId,
      projectId: event.projectId ?? null,
      taskId: event.taskId,
      elicitationId: event.elicitationId ?? null,
    });
  };

  return {
    channels,
    inviteStore,
    bark,
    handleAdminApi,
    notifyAttention,
    reloadRelay,
    startBonjour,
    getStatus,
    stop() {
      stopped = true;
      stopBonjour();
      stopRelay();
      channels.closeAll();
    },
  };
}
