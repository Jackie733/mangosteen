import { randomBytes } from "node:crypto";
import { MangosteenError } from "../core/errors.ts";
import {
  computeRelayMailboxId,
  ensureMobileIdentity,
  listPairedMobileClients,
  readMobileConfig,
  revokePairedMobileClient,
  writeMobileConfig,
  type MobileClientPolicy,
} from "../core/mobile_auth.ts";
import { formatSasCode } from "../core/noise_e2ee.ts";
import { ensureRuntimeId } from "../core/runtime_lease.ts";
import { readDaemonInfo, resolveHubDir } from "../hub/registry.ts";
import type { ParsedArgs } from "./args.ts";
import { isDaemonHealthy } from "./daemon.ts";
import { printJson } from "./helpers.ts";
import { requestLocalHubJson } from "./hub_http.ts";

const MOBILE_USAGE = [
  "用法：",
  "  mgs mobile status [--json]",
  "  mgs mobile pair [--read-only] [--allow-deliver] [--projects <id1,id2>] [--ttl <秒>] [--lan <host:port>] [--json]",
  "  mgs mobile approve <inviteId> [--name <显示名>] [--read-only] [--allow-deliver] [--projects <id1,id2>] [--json]",
  "  mgs mobile reject <inviteId> [--json]",
  "  mgs mobile list [--json]",
  "  mgs mobile revoke <clientId> [--json]",
  "  mgs mobile relay set <wssUrl> [--token <secret>] | clear [--json]",
  "  mgs mobile bark set <serverUrl> --key <deviceKey> [--encrypt] [--enc-key <base64url>] | test | clear [--json]",
].join("\n");

async function callRunningHubMobile<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  pathname: string,
  hubDir: string,
  body?: unknown,
): Promise<{ reachable: true; data: T } | { reachable: false }> {
  const daemon = readDaemonInfo();
  if (!daemon) return { reachable: false };
  if (!(await isDaemonHealthy(daemon, hubDir))) return { reachable: false };
  let host = daemon.hostname;
  if (!host) {
    try {
      host = new URL(daemon.url).hostname;
    } catch {
      host = "127.0.0.1";
    }
  }
  const data = await requestLocalHubJson<T>(host, daemon.port, method, pathname, hubDir, body, AbortSignal.timeout(8_000));
  return { reachable: true, data };
}

function parsePolicyFlags(flags: Map<string, string | boolean>): Partial<MobileClientPolicy> {
  const readOnly = flags.get("read-only") === true;
  const allowDeliver = flags.get("allow-deliver") === true;
  const projectsFlag = flags.get("projects");
  const allowedProjectIds =
    typeof projectsFlag === "string"
      ? projectsFlag
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  return {
    projectScope: allowedProjectIds.length > 0 ? "allowlist" : "all",
    allowedProjectIds,
    canChat: !readOnly,
    canElicit: !readOnly,
    canDeliver: !readOnly && allowDeliver,
    canTerminal: false,
  };
}

export async function executeMobileCommand(parsed: ParsedArgs, asJson: boolean): Promise<number> {
  const { positionals, flags } = parsed;
  const action = positionals[0] ?? "status";
  const hubDir = resolveHubDir();

  if (action === "status") {
    const live = await callRunningHubMobile<Record<string, unknown>>("GET", "/api/hub/mobile/status", hubDir);
    if (live.reachable) {
      if (asJson) {
        printJson({ serviceReachable: true, ...live.data });
      } else {
        const d = live.data;
        const relay = (d.relay ?? {}) as Record<string, unknown>;
        const bark = (d.bark ?? {}) as Record<string, unknown>;
        const clients = Array.isArray(d.clients) ? d.clients : [];
        process.stdout.write(
          [
            `Mangosteen 移动端配对状态（Runtime 在线）`,
            `  Runtime ID:   ${String(d.runtimeId ?? "")}`,
            `  设备指纹:      ${String(d.fingerprint ?? "")}`,
            `  盲中继状态:    ${relay.configured ? `${String(relay.status)} (${String(relay.url)})` : "未配置"}`,
            `  Bark 推送:    ${bark.enabled ? `已启用 (${String(bark.serverUrl)}${bark.encrypted ? " · AES-256-GCM 加密" : ""})` : "未启用"}`,
            `  已配对设备:    ${clients.length} 台（当前在线会话 ${String(d.activeSessions ?? 0)} 个）`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }

    const identity = ensureMobileIdentity(hubDir);
    const runtimeId = ensureRuntimeId(hubDir);
    const cfg = readMobileConfig(hubDir);
    const clients = listPairedMobileClients(hubDir);
    const offlineStatus = {
      serviceReachable: false,
      runtimeId,
      publicKeyB64: identity.publicKeyB64,
      fingerprint: identity.fingerprint,
      mailboxId: computeRelayMailboxId(runtimeId, identity.publicKeyB64),
      relay: { configured: Boolean(cfg.relayUrl), url: cfg.relayUrl ?? null, status: "offline" },
      bark: { enabled: Boolean(cfg.bark?.enabled), serverUrl: cfg.bark?.serverUrl ?? null, encrypted: Boolean(cfg.bark?.encryptionKeyB64) },
      clients,
    };
    if (asJson) {
      printJson(offlineStatus);
    } else {
      process.stdout.write(
        [
          `Mangosteen 移动端配对状态（本机 Runtime 未运行）`,
          `  Runtime ID:   ${runtimeId}`,
          `  设备指纹:      ${identity.fingerprint}`,
          `  盲中继配置:    ${cfg.relayUrl ?? "未配置"}`,
          `  已配对设备:    ${clients.length} 台`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  }

  if (action === "list") {
    const clients = listPairedMobileClients(hubDir);
    if (asJson) {
      printJson({ clients });
    } else if (clients.length === 0) {
      process.stdout.write("尚未配对任何移动设备（运行 mgs mobile pair 生成一次性配对邀请）。\n");
    } else {
      for (const c of clients) {
        const perm = [
          c.policy.canChat ? "对话" : "只读",
          c.policy.canElicit ? "审批" : null,
          c.policy.canDeliver ? "交付" : null,
        ]
          .filter(Boolean)
          .join("/");
        const scope = c.policy.projectScope === "allowlist" ? `白名单(${c.policy.allowedProjectIds.length})` : "全部项目";
        process.stdout.write(`  ${c.id}  ${c.name}  [${perm} · ${scope}]  指纹: ${c.fingerprint}\n`);
      }
    }
    return 0;
  }

  if (action === "pair") {
    const ttlFlag = flags.get("ttl");
    const ttlSec = typeof ttlFlag === "string" ? Number(ttlFlag) : 300;
    const lanFlag = flags.get("lan");
    const policy = parsePolicyFlags(flags);
    const live = await callRunningHubMobile<{
      invite: { inviteId: string; uri: string; expiresAt: number; status: string };
    }>("POST", "/api/hub/mobile/invites", hubDir, {
      policy,
      ttlMs: Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec * 1000 : 300_000,
      ...(typeof lanFlag === "string" && lanFlag.trim() ? { lanAddress: lanFlag.trim() } : {}),
    });
    if (!live.reachable) {
      throw new MangosteenError("node_offline", "本机 Mangosteen Runtime 未运行，请先执行 mgs start 或 mgs serve 后再配对");
    }
    const { invite } = live.data;
    if (asJson) {
      printJson({ invite });
    } else {
      process.stdout.write(
        [
          "已生成一次性移动端配对邀请（5 分钟内单次有效，不含长期密钥）：",
          `  邀请 ID: ${invite.inviteId}`,
          `  配对链接: ${invite.uri}`,
          "",
          "在 iPhone App 中扫码或粘贴上方链接后，执行以下命令核对 6 位确认码并批准：",
          `  mgs mobile status --json   # 查看 6 位 SAS 核对码`,
          `  mgs mobile approve ${invite.inviteId}`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  }

  if (action === "approve") {
    const inviteId = positionals[1]?.trim() ?? "";
    if (!inviteId) throw new MangosteenError("invalid_input", "请提供 inviteId（例如 mgs mobile approve inv-...）");
    const nameFlag = flags.get("name");
    const hasPolicyOverrides =
      flags.has("read-only") || flags.has("allow-deliver") || flags.has("projects");
    const live = await callRunningHubMobile<{
      client: { id: string; name: string; fingerprint: string };
      invite: { sasCode: string | null };
    }>("POST", `/api/hub/mobile/invites/${encodeURIComponent(inviteId)}/approve`, hubDir, {
      ...(typeof nameFlag === "string" && nameFlag.trim() ? { name: nameFlag.trim() } : {}),
      ...(hasPolicyOverrides ? { policy: parsePolicyFlags(flags) } : {}),
    });
    if (!live.reachable) {
      throw new MangosteenError("node_offline", "本机 Mangosteen Runtime 未运行");
    }
    if (asJson) {
      printJson(live.data);
    } else {
      const sas = live.data.invite?.sasCode ? `（确认码 ${formatSasCode(live.data.invite.sasCode)}）` : "";
      process.stdout.write(
        `已批准移动设备配对${sas}：${live.data.client.name} (${live.data.client.id}) · 指纹 ${live.data.client.fingerprint}\n`,
      );
    }
    return 0;
  }

  if (action === "reject") {
    const inviteId = positionals[1]?.trim() ?? "";
    if (!inviteId) throw new MangosteenError("invalid_input", "请提供 inviteId");
    const live = await callRunningHubMobile<{ rejected: boolean }>(
      "POST",
      `/api/hub/mobile/invites/${encodeURIComponent(inviteId)}/reject`,
      hubDir,
      {},
    );
    if (!live.reachable) {
      throw new MangosteenError("node_offline", "本机 Mangosteen Runtime 未运行");
    }
    if (asJson) printJson(live.data);
    else process.stdout.write(live.data.rejected ? `已拒绝配对邀请 ${inviteId}。\n` : `配对邀请 ${inviteId} 不存在或已结束。\n`);
    return 0;
  }

  if (action === "revoke") {
    const clientId = positionals[1]?.trim() ?? "";
    if (!clientId) throw new MangosteenError("invalid_input", "请提供要撤销的设备 ID（运行 mgs mobile list 查看）");
    const live = await callRunningHubMobile<{ revoked: boolean; disconnectedSessions: number }>(
      "DELETE",
      `/api/hub/mobile/clients/${encodeURIComponent(clientId)}`,
      hubDir,
    );
    if (live.reachable) {
      if (asJson) printJson(live.data);
      else {
        process.stdout.write(
          live.data.revoked
            ? `已撤销移动设备 ${clientId}，并立即断开 ${live.data.disconnectedSessions} 个活跃连接。\n`
            : `未找到设备 ${clientId}。\n`,
        );
      }
      return 0;
    }
    const localRev = await revokePairedMobileClient(clientId, hubDir);
    if (asJson) printJson({ ...localRev, disconnectedSessions: 0, serviceReachable: false });
    else process.stdout.write(localRev.revoked ? `已从离线配置撤销设备 ${clientId}。\n` : `未找到设备 ${clientId}。\n`);
    return 0;
  }

  if (action === "relay") {
    const sub = positionals[1] ?? "";
    if (sub === "set") {
      const relayUrl = positionals[2]?.trim() ?? "";
      if (!relayUrl) throw new MangosteenError("invalid_input", "请提供盲中继地址，例如 mgs mobile relay set wss://relay.example.com/v1");
      const tokenFlag = flags.get("token");
      const patch = {
        relayUrl,
        ...(typeof tokenFlag === "string" ? { relayToken: tokenFlag } : {}),
      };
      const live = await callRunningHubMobile<Record<string, unknown>>("PUT", "/api/hub/mobile/config", hubDir, patch);
      const result = live.reachable ? live.data : await writeMobileConfig(patch, hubDir);
      if (asJson) printJson(result);
      else process.stdout.write(`已保存盲中继地址：${relayUrl}${live.reachable ? "（已实时重载连接）" : "（下次启动 Runtime 生效）"}\n`);
      return 0;
    }
    if (sub === "clear") {
      const patch = { relayUrl: null, relayToken: null };
      const live = await callRunningHubMobile<Record<string, unknown>>("PUT", "/api/hub/mobile/config", hubDir, patch);
      const result = live.reachable ? live.data : await writeMobileConfig(patch, hubDir);
      if (asJson) printJson(result);
      else process.stdout.write("已清除盲中继配置。\n");
      return 0;
    }
    throw new MangosteenError("invalid_input", MOBILE_USAGE);
  }

  if (action === "bark") {
    const sub = positionals[1] ?? "";
    if (sub === "set") {
      const serverUrl = positionals[2]?.trim() ?? "";
      const keyFlag = flags.get("key");
      const deviceKey = typeof keyFlag === "string" ? keyFlag.trim() : "";
      if (!serverUrl || !deviceKey) {
        throw new MangosteenError("invalid_input", "用法：mgs mobile bark set https://bark.example.com --key <deviceKey> [--encrypt]");
      }
      const encKeyFlag = flags.get("enc-key");
      const generateEnc = flags.get("encrypt") === true;
      const encryptionKeyB64 =
        typeof encKeyFlag === "string" && encKeyFlag.trim()
          ? encKeyFlag.trim()
          : generateEnc
            ? randomBytes(32).toString("base64url")
            : null;
      const patch = {
        bark: {
          enabled: true,
          serverUrl,
          deviceKey,
          encryptionKeyB64,
        },
      };
      const live = await callRunningHubMobile<Record<string, unknown>>("PUT", "/api/hub/mobile/config", hubDir, patch);
      const result = live.reachable ? live.data : await writeMobileConfig(patch, hubDir);
      if (asJson) {
        printJson({ ...result, ...(generateEnc ? { generatedEncryptionKeyB64: encryptionKeyB64 } : {}) });
      } else {
        process.stdout.write(`已保存 Bark 推送配置：${serverUrl}\n`);
        if (generateEnc && encryptionKeyB64) {
          process.stdout.write(`已生成 AES-256-GCM 推送加密密钥（请填入 iPhone Bark App 加密设置）：\n  ${encryptionKeyB64}\n`);
        }
      }
      return 0;
    }
    if (sub === "test") {
      const live = await callRunningHubMobile<Record<string, unknown>>("POST", "/api/hub/mobile/bark/test", hubDir, {});
      if (!live.reachable) {
        throw new MangosteenError("node_offline", "本机 Mangosteen Runtime 未运行");
      }
      if (asJson) printJson(live.data);
      else process.stdout.write(`Bark 测试推送结果：${JSON.stringify(live.data)}\n`);
      return 0;
    }
    if (sub === "clear") {
      const patch = { bark: null };
      const live = await callRunningHubMobile<Record<string, unknown>>("PUT", "/api/hub/mobile/config", hubDir, patch);
      const result = live.reachable ? live.data : await writeMobileConfig(patch, hubDir);
      if (asJson) printJson(result);
      else process.stdout.write("已清除 Bark 推送配置。\n");
      return 0;
    }
    throw new MangosteenError("invalid_input", MOBILE_USAGE);
  }

  throw new MangosteenError("invalid_input", MOBILE_USAGE);
}
