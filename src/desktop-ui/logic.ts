import type {
  AnswerElicitationResult,
  BridgeRouteMode,
  ConnectionStatus,
  DesktopEnvironmentInfo,
  DeviceRuntimeProvisionResponse,
  DirectConnectionStatus,
  HubProfileKind,
  HubProfileView,
  LocalServiceStatus,
  MobileExportStatus,
  NavigatePayload,
  OobStateSnapshot,
  QuickProjectOption,
  SshForwardInput,
  WorkspaceElicitationItem,
  WorkspaceInboxTaskItem,
  WorkspaceSnapshot,
  WorkspaceSourceSnapshot,
  WslKeepaliveStatus,
} from "./types.ts";

export type StatusTone = "ok" | "info" | "warn" | "err" | "muted";
export type SettingsSection =
  | "general"
  | "connections"
  | "channels"
  | "models"
  | "mcp"
  | "projects";
export type MainView = "workspace" | "automations";
export type DesktopSidebarMode = "timeline" | "projects";

export function getDevicesWarningTone(
  sources: readonly WorkspaceSourceSnapshot[],
): "err" | "warn" | null {
  let hasWarn = false;
  for (const s of sources) {
    if (s.status === "offline" || s.status === "identity_mismatch") {
      return "err";
    }
    if (s.status === "upgrade_required" || s.status === "auth_required") {
      hasWarn = true;
    }
  }
  return hasWarn ? "warn" : null;
}

export const ATTENTION_PRIORITY: Record<string, number> = {
  needs_attention: 0,
  checks_failed: 1,
  review_concern: 2,
  ready_to_deliver: 3,
  running: 4,
  idle: 5,
  closed: 6,
};

export function isAttentionStatus(status: string): boolean {
  return (
    status === "needs_attention" ||
    status === "checks_failed" ||
    status === "review_concern" ||
    status === "ready_to_deliver"
  );
}

export function taskStatusMeta(status: string): {
  label: string;
  tone: StatusTone;
  priority: number;
} {
  switch (status) {
    case "needs_attention":
      return { label: "等待确认", tone: "warn", priority: 0 };
    case "checks_failed":
      return { label: "检查失败", tone: "err", priority: 1 };
    case "review_concern":
      return { label: "评审关注", tone: "warn", priority: 2 };
    case "ready_to_deliver":
      return { label: "待交付", tone: "ok", priority: 3 };
    case "running":
      return { label: "运行中", tone: "info", priority: 4 };
    case "closed":
      return { label: "已关闭", tone: "muted", priority: 6 };
    default:
      return { label: "空闲", tone: "muted", priority: 5 };
  }
}

export function connectionStatusMeta(status: ConnectionStatus | string): {
  label: string;
  tone: StatusTone;
} {
  switch (status) {
    case "online":
      return { label: "在线", tone: "ok" };
    case "connecting":
      return { label: "连接中", tone: "info" };
    case "auth_required":
      return { label: "需认证", tone: "warn" };
    case "identity_mismatch":
      return { label: "身份变更", tone: "err" };
    case "upgrade_required":
      return { label: "需升级", tone: "warn" };
    case "offline":
      return { label: "离线", tone: "err" };
    case "idle":
      return { label: "未加入", tone: "muted" };
    default:
      return { label: "未知", tone: "muted" };
  }
}

export function profileStatusBadgeMeta(profile: HubProfileView): {
  label: string;
  tone: StatusTone;
} {
  if (profile.connectionStatus === "upgrade_required") {
    return { label: "需升级", tone: "warn" };
  }
  if (profile.connectionStatus === "identity_mismatch") {
    return { label: "身份变更", tone: "err" };
  }
  if (profile.connectionStatus === "auth_required") {
    return { label: "需认证", tone: "warn" };
  }
  if (!profile.includeInWorkspace) {
    return { label: "未加入", tone: "muted" };
  }
  return connectionStatusMeta(profile.connectionStatus);
}

export type ProfilePrimaryAction = "upgrade" | "rebind" | "join" | "open" | "reconnect";

/**
 * Selects AT MOST ONE smart contextual primary action per profile row in Settings -> 设备与连接.
 * CRITICAL: NEVER returns "join" for `upgrade_required` profiles — always offers "upgrade" first.
 */
export function getProfilePrimaryAction(profile: HubProfileView): ProfilePrimaryAction {
  if (profile.connectionStatus === "upgrade_required") return "upgrade";
  if (profile.connectionStatus === "identity_mismatch") return "rebind";
  if (!profile.includeInWorkspace) return "join";
  if (profile.connectionStatus === "online") return "open";
  return "reconnect";
}

export function getProfileSubtitle(profile: HubProfileView): string {
  const kind = profileKindLabel(profile);
  const endpoint =
    profile.kind === "remote_ssh" && profile.useSshTunnel && profile.sshTarget
      ? `${profile.sshTarget} → 127.0.0.1:${profile.sshRemotePort || 4318}`
      : profile.url.replace(/^https?:\/\//, "");
  return kind ? `${kind} · ${endpoint}` : endpoint;
}

export function getUndiscoveredWslDistros(
  env: DesktopEnvironmentInfo | null,
  profiles: HubProfileView[],
): string[] {
  if (!env || env.platform !== "windows" || !Array.isArray(env.wslDistros)) return [];
  const saved = new Set(
    profiles
      .filter((p) => p.kind === "local_wsl" && p.wslDistro)
      .map((p) => String(p.wslDistro).trim().toLowerCase()),
  );
  return env.wslDistros.filter((d) => !saved.has(d.trim().toLowerCase()));
}

export function parseHashRoute(hash: string): {
  settingsOpen: boolean;
  settingsSection: SettingsSection;
} {
  const clean = hash.replace(/^#/, "").trim().toLowerCase();
  if (clean === "settings" || clean === "settings/general") {
    return { settingsOpen: true, settingsSection: "general" };
  }
  if (clean === "manage" || clean === "settings/connections" || clean === "settings/devices") {
    return { settingsOpen: true, settingsSection: "connections" };
  }
  if (clean === "settings/notifications" || clean === "settings/about") {
    return { settingsOpen: true, settingsSection: "general" };
  }
  if (clean === "settings/channels") {
    return { settingsOpen: true, settingsSection: "channels" };
  }
  if (clean === "settings/models" || clean === "settings/cli") {
    return { settingsOpen: true, settingsSection: "models" };
  }
  if (clean === "settings/mcp") {
    return { settingsOpen: true, settingsSection: "mcp" };
  }
  if (clean === "settings/projects" || clean === "settings/workspace") {
    return { settingsOpen: true, settingsSection: "projects" };
  }
  return { settingsOpen: false, settingsSection: "general" };
}

export function viaLabel(via?: string | null): string {
  switch (via) {
    case "loopback":
      return "本机回环";
    case "wsl_loopback":
      return "WSL 回环直连";
    case "ssh_tunnel":
      return "SSH 加密隧道";
    case "direct_http":
      return "HTTP 直连";
    default:
      return "直连";
  }
}

export function localServiceMeta(
  info: LocalServiceStatus | null | undefined,
  source?: Partial<WorkspaceSourceSnapshot>,
): { label: string; tone: StatusTone; detail: string } {
  const state = info?.state || "unknown";
  const version = info?.version || source?.hubVersion || null;
  const pid = typeof info?.pid === "number" ? info.pid : null;
  let label = "未知";
  let tone: StatusTone = "muted";
  if (state === "running") {
    label = version ? `运行中 · v${version}` : "运行中";
    tone = "ok";
  } else if (state === "stopped") {
    label = "未运行";
    tone = "err";
  } else if (state === "unreachable") {
    label = "不可达";
    tone = "err";
  }
  const parts: string[] = [];
  if (info?.detail) parts.push(info.detail);
  if (pid) parts.push(`PID ${pid}`);
  if (source?.runtimeId) parts.push(`runtime ${shortId(source.runtimeId)}`);
  return { label, tone, detail: parts.join(" · ") || "等待状态探测" };
}

export function directStatusMeta(
  info: DirectConnectionStatus | null | undefined,
  source?: Partial<WorkspaceSourceSnapshot>,
): { label: string; tone: StatusTone; detail: string } {
  const state = info?.state || source?.status || "offline";
  const base = connectionStatusMeta(state);
  const via = viaLabel(info?.via);
  let label = base.label;
  if (state === "online") label = `已直连（${via}）`;
  else if (state === "connecting") label = `连接中（${via}）`;
  else if (state === "offline") label = `未连通（${via}）`;
  const parts: string[] = [];
  if (info?.detail) parts.push(info.detail);
  else if (source?.error) parts.push(source.error);
  if (source?.lastSeenAt) {
    parts.push(`最近同步 ${formatRelativeTime(source.lastSeenAt)}`);
  }
  return {
    label,
    tone: base.tone,
    detail: parts.join(" · ") || (state === "online" ? "桌面端直连正常" : "暂无直连详情"),
  };
}

export function isLoopbackHostname(rawHost: string | null | undefined): boolean {
  let host = String(rawHost || "").trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    return (
      Number(ipv4Match[1]) <= 255 &&
      Number(ipv4Match[2]) <= 255 &&
      Number(ipv4Match[3]) <= 255
    );
  }
  return false;
}

export function isInsecurePlaintextLanUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "ws:") return false;
  return !isLoopbackHostname(parsed.hostname);
}

export function isMobileExportConfigured(info: MobileExportStatus | null | undefined): boolean {
  if (!info || typeof info !== "object") return false;
  if (info.configured === true) return true;
  if (info.enabled === true) return true;
  if (info.state === "connected" || info.state === "disconnected") return true;
  return Boolean(String(info.hubUrl || "").trim() && String(info.nodeId || "").trim());
}

export function parsePortOrDefault(raw: string | number | null | undefined, fallback: number): number {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

export function buildSshForwardInput(opts: {
  enabled?: boolean;
  sshTarget?: string;
  remoteHost?: string;
  remotePort?: string | number;
  localPort?: string | number;
} | null): SshForwardInput | null {
  if (!opts || !opts.enabled) return null;
  const sshTarget = String(opts.sshTarget || "").trim();
  if (!sshTarget) return null;
  const remoteHost = String(opts.remoteHost || "").trim() || "127.0.0.1";
  const remotePort = parsePortOrDefault(opts.remotePort, 4318);
  const localPort = parsePortOrDefault(opts.localPort, 14318);
  return {
    sshTarget,
    remoteHost,
    remotePort,
    localPort,
  };
}

export interface ProvisionSummaryItem {
  label: string;
  value: string;
  tone?: StatusTone;
  mono?: boolean;
}

export interface ProvisionSummaryView {
  title: string;
  items: ProvisionSummaryItem[];
  warning: string | null;
}

export function formatProvisionSummary(
  res: Partial<DeviceRuntimeProvisionResponse> | null | undefined,
  contextLabel?: string,
): ProvisionSummaryView {
  const provision = res?.provision;
  const profile = res?.profile ?? null;
  const keepaliveStatus = res?.keepaliveStatus ?? null;
  const keepaliveError = res?.keepaliveError ?? null;

  const items: ProvisionSummaryItem[] = [];
  if (provision?.version) {
    items.push({
      label: "Runtime 版本",
      value: `v${provision.version}${provision.upgradedBinary ? "（已安装/升级）" : "（已是最新）"}`,
      tone: "ok",
    });
  } else if (provision?.upgradedBinary) {
    items.push({ label: "Runtime 二进制", value: "已安装 / 升级", tone: "ok" });
  }

  if (provision?.migratedLegacyNode) {
    items.push({
      label: "旧节点迁移",
      value: "已安全停卸旧 mgs node 并保留共享凭据",
      tone: "ok",
    });
  }

  if (provision?.backupDir) {
    items.push({
      label: "配置备份目录",
      value: String(provision.backupDir),
      mono: true,
    });
  }

  if (provision?.mobileExportEnabled) {
    items.push({
      label: "共享到手机入口",
      value: "已自动启用出站共享",
      tone: "ok",
    });
  }

  if (profile) {
    items.push({
      label: "工作空间",
      value: profile.includeInWorkspace
        ? `已加入工作空间（${profile.name || profile.id}）`
        : `已保存配置（${profile.name || profile.id}）`,
      tone: profile.includeInWorkspace ? "ok" : "info",
    });
  }

  if (keepaliveStatus?.enabled) {
    items.push({
      label: "WSL 登录后保活",
      value: keepaliveStatus.taskName ? `已开启（${keepaliveStatus.taskName}）` : "已开启",
      tone: "ok",
    });
  }

  const title =
    contextLabel ||
    (provision?.migratedLegacyNode
      ? "Runtime 安装与旧节点迁移完成"
      : provision?.upgradedBinary
        ? "Runtime 升级完成"
        : "Runtime 已就绪");

  return {
    title,
    items,
    warning: keepaliveError ? `保活提示（非致命）：${keepaliveError}` : null,
  };
}

export interface ClassifiedMigrationError {
  headline: string;
  hint: string;
  raw: string;
  isActiveTaskBlock: boolean;
  isInsecureLanBlock: boolean;
  isSourceInstallBlock: boolean;
  isMissingClientConfig: boolean;
}

export function classifyMigrationError(err: unknown): ClassifiedMigrationError {
  const raw = String(err || "").trim();
  const lower = raw.toLowerCase();

  const isActiveTaskBlock =
    lower.includes("active task") ||
    lower.includes("running task") ||
    lower.includes("active_tasks") ||
    raw.includes("活动任务") ||
    raw.includes("运行中任务") ||
    raw.includes("正在运行的任务");

  const isInsecureLanBlock =
    lower.includes("allow-insecure-lan") ||
    lower.includes("allowinsecurelan") ||
    lower.includes("insecure_lan") ||
    raw.includes("明文") ||
    raw.includes("非回环");

  const isSourceInstallBlock =
    lower.includes("installmode=source") ||
    lower.includes("source-repo") ||
    lower.includes("symlink") ||
    raw.includes("源码安装") ||
    raw.includes("软链接");

  const isMissingClientConfig =
    lower.includes("node_client") ||
    lower.includes("not configured") ||
    raw.includes("未配置") ||
    raw.includes("尚未配置");

  if (isActiveTaskBlock) {
    return {
      headline: "存在运行中任务，已安全中止迁移",
      hint: "为防止中断进行中的 Agent 任务或审批，请先等待任务完成或手动停止后重试。",
      raw,
      isActiveTaskBlock: true,
      isInsecureLanBlock: false,
      isSourceInstallBlock: false,
      isMissingClientConfig: false,
    };
  }

  if (isInsecureLanBlock) {
    return {
      headline: "明文局域网地址被安全策略拦截",
      hint: "建议配置「自动建立 SSH 加密转发」或改用 https:// / wss://；如确需局域网明文连接，请显式勾选允许明文地址确认项。",
      raw,
      isActiveTaskBlock: false,
      isInsecureLanBlock: true,
      isSourceInstallBlock: false,
      isMissingClientConfig: false,
    };
  }

  if (isSourceInstallBlock) {
    return {
      headline: "检测到源码方式安装的 mgs，已跳过自动覆盖",
      hint: "为保护本地开发仓库，请在源码仓库中拉取最新代码并重新构建，或改用独立发行版二进制。",
      raw,
      isActiveTaskBlock: false,
      isInsecureLanBlock: false,
      isSourceInstallBlock: true,
      isMissingClientConfig: false,
    };
  }

  if (isMissingClientConfig) {
    return {
      headline: "尚未配置手机共享入口凭据",
      hint: "请点击「配置」填写手机入口 Hub 地址、节点 ID 与节点令牌（或配置 SSH 加密转发）。",
      raw,
      isActiveTaskBlock: false,
      isInsecureLanBlock: false,
      isSourceInstallBlock: false,
      isMissingClientConfig: true,
    };
  }

  return {
    headline: raw || "操作失败",
    hint: "请展开日志查看详细输出并排查后重试。",
    raw,
    isActiveTaskBlock: false,
    isInsecureLanBlock: false,
    isSourceInstallBlock: false,
    isMissingClientConfig: false,
  };
}

export function mobileExportMeta(info: MobileExportStatus | null | undefined): {
  label: string;
  tone: StatusTone;
  detail: string;
  configured: boolean;
  enabled: boolean;
} {
  const state = info?.state || "unknown";
  const configured = isMobileExportConfigured(info);
  const enabled = Boolean(info?.enabled || state === "connected" || state === "disconnected");
  let label = "状态未知";
  let tone: StatusTone = "muted";
  let detail = info?.error || "";

  if (state === "connected" || (info?.enabled && info?.connected)) {
    label = info?.nodeId ? `已共享 · ${info.nodeId}` : "已共享并在线";
    tone = "ok";
    detail = detail || (info?.hubUrl ? `出站至 ${info.hubUrl}` : "手机入口可访问本机项目");
  } else if (state === "disconnected" || (info?.enabled && !info?.connected)) {
    label = info?.nodeId ? `共享已断开 · ${info.nodeId}` : "共享已断开";
    tone = "warn";
    detail = detail || (info?.hubUrl ? `等待重连 ${info.hubUrl}` : "本机服务正常，出站隧道未连通");
  } else if (state === "disabled") {
    label = "未开启共享";
    tone = "muted";
    if (!detail && configured && info?.nodeId && info?.hubUrl) {
      detail = `已保存配置（${info.nodeId} → ${info.hubUrl}），可一键重新开启`;
    } else {
      detail = detail || "仅本机直连可用，未向手机入口共享";
    }
  } else if (state === "unsupported") {
    label = "不支持";
    tone = "muted";
    detail = detail || "当前服务版本不支持出站共享，请先一键升级 Runtime";
  } else {
    label = "不可查询";
    tone = "muted";
    detail = detail || "服务不可达，无法读取共享状态";
  }
  return { label, tone, detail, configured, enabled };
}

export function keepaliveMeta(
  info: WslKeepaliveStatus | null | undefined,
  source?: Partial<WorkspaceSourceSnapshot>,
): {
  label: string;
  tone: StatusTone;
  detail: string;
  supported: boolean;
  enabled: boolean;
  active: boolean;
} {
  const isWsl = source?.kind === "local_wsl" || Boolean(info?.distro);
  const supported = Boolean(info?.supported);
  const enabled = Boolean(info?.enabled);
  const active = Boolean(info?.active);

  if (!isWsl && !supported) {
    return {
      label: "不适用",
      tone: "muted",
      detail: info?.detail || "仅 Windows 本机 WSL 设备需要登录保活",
      supported: false,
      enabled: false,
      active: false,
    };
  }
  if (!supported) {
    return {
      label: "当前平台不支持",
      tone: "muted",
      detail: info?.detail || "仅 Windows 桌面端支持注册 WSL 登录保活任务",
      supported: false,
      enabled,
      active,
    };
  }
  if (enabled && active) {
    return {
      label: "已开启（运行中）",
      tone: "ok",
      detail: info?.detail || (info?.taskName ? `登录任务 ${info.taskName}` : "退出桌面后仍保持 WSL 在线"),
      supported: true,
      enabled: true,
      active: true,
    };
  }
  if (enabled) {
    return {
      label: "已开启（等待启动）",
      tone: "info",
      detail: info?.detail || (info?.taskName ? `登录任务 ${info.taskName}` : "已注册 Windows 登录任务"),
      supported: true,
      enabled: true,
      active: false,
    };
  }
  return {
    label: "已关闭",
    tone: "muted",
    detail: info?.detail || "默认关闭；开启后将注册登录任务保持此 WSL 在线",
    supported: true,
    enabled: false,
    active: false,
  };
}

export function profileKindLabel(
  profile: { kind?: string; wslDistro?: string | null; useSshTunnel?: boolean } | null | undefined,
): string {
  if (!profile) return "";
  if (profile.kind === "local_windows") return "本机 Windows";
  if (profile.kind === "local_mac") return "本机";
  if (profile.kind === "local_wsl") {
    return profile.wslDistro ? `WSL2 · ${profile.wslDistro}` : "WSL2";
  }
  if (profile.kind === "remote_ssh") {
    return profile.useSshTunnel ? "SSH 隧道" : "SSH";
  }
  return "已有服务";
}

export function shortId(value?: string | null): string {
  const s = String(value || "").trim();
  if (!s) return "";
  return s.length > 8 ? s.slice(0, 8) : s;
}

export function formatRelativeTime(ts?: number | null): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const diff = Date.now() - n;
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  const d = new Date(n);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${m}/${day}`;
}

export function formatDateTime(ts?: number | null): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n).toLocaleString("zh-CN");
  } catch {
    return "";
  }
}

export function isTimeoutError(err: unknown): boolean {
  const text = String(err || "").toLowerCase();
  return (
    text.includes("结果未知") ||
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("超时") ||
    text.includes("deadline") ||
    text.includes("unknown_outcome")
  );
}

export function isConflictError(err: unknown): boolean {
  const text = String(err || "").toLowerCase();
  return (
    text.includes("revision_conflict") ||
    text.includes("已处理") ||
    text.includes("already") ||
    text.includes("409") ||
    text.includes("conflict") ||
    text.includes("not found") ||
    text.includes("expired")
  );
}

export interface AnswerOutcome {
  kind: "ok" | "conflict" | "timeout" | "error";
  tone: StatusTone;
  bannerText: string;
}

export function formatAnswerOutcome(
  res: AnswerElicitationResult | null | undefined,
  err: unknown,
): AnswerOutcome {
  if (err) {
    if (isConflictError(err)) {
      return { kind: "conflict", tone: "info", bannerText: "已处理，已刷新" };
    }
    if (isTimeoutError(err)) {
      return { kind: "timeout", tone: "warn", bannerText: "结果未知，请刷新确认" };
    }
    return { kind: "error", tone: "err", bannerText: String(err) };
  }
  if (res && res.conflict) {
    return {
      kind: "conflict",
      tone: "info",
      bannerText:
        res.message && res.message.includes("已处理，已刷新")
          ? res.message
          : "已处理，已刷新（该确认项已在其他端处理）",
    };
  }
  if (res && res.unknownOutcome) {
    return {
      kind: "timeout",
      tone: "warn",
      bannerText:
        res.message && res.message.includes("结果未知，请刷新确认")
          ? res.message
          : "结果未知，请刷新确认",
    };
  }
  if (res && res.ok === false) {
    const msg = res.message || "提交确认失败";
    if (isConflictError(msg)) {
      return { kind: "conflict", tone: "info", bannerText: "已处理，已刷新" };
    }
    if (isTimeoutError(msg)) {
      return { kind: "timeout", tone: "warn", bannerText: "结果未知，请刷新确认" };
    }
    return { kind: "error", tone: "err", bannerText: msg };
  }
  return {
    kind: "ok",
    tone: "ok",
    bannerText: res?.message || "已提交确认并刷新",
  };
}

export type QuickElicitationChoice =
  | { simple: false }
  | { simple: true; kind: "confirm" }
  | { simple: true; kind: "boolean"; key: string }
  | { simple: true; kind: "enum"; key: string; options: string[]; labels: string[] };

export function extractQuickElicitationChoices(
  item: WorkspaceElicitationItem | null | undefined,
): QuickElicitationChoice {
  const fields = Array.isArray(item?.fields) ? item.fields : [];
  if (item?.mode === "url") return { simple: false };
  if (fields.length === 0) return { simple: true, kind: "confirm" };
  if (fields.length !== 1) return { simple: false };
  const field = fields[0];
  if (!field || field.secret) return { simple: false };
  const fieldKind = field.kind || field.type;
  if (fieldKind === "boolean") {
    return { simple: true, kind: "boolean", key: field.key };
  }
  if (
    (fieldKind === "single_select" || fieldKind === "select") &&
    Array.isArray(field.options) &&
    field.options.length > 0 &&
    field.options.length <= 4
  ) {
    return {
      simple: true,
      kind: "enum",
      key: field.key,
      options: field.options.map((opt) => (typeof opt === "string" ? opt : opt.value)),
      labels: field.options.map((opt) => (typeof opt === "string" ? opt : opt.label || opt.value)),
    };
  }
  return { simple: false };
}

export function makeTaskIdentityKey(item: {
  runtimeId?: string | null;
  profileId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  id?: string | null;
}): string {
  const scope = item?.runtimeId || item?.profileId || "unknown";
  const projectId = item?.projectId || "";
  const taskId = item?.taskId || item?.id || "";
  return `${scope}::${projectId}::${taskId}`;
}

export function makeElicitationKey(item: {
  runtimeId?: string | null;
  profileId?: string | null;
  runId?: string | null;
  elicitationId?: string | null;
}): string {
  const scope = item?.runtimeId || item?.profileId || "unknown";
  return `${scope}::${item?.runId || ""}::${item?.elicitationId || ""}`;
}

export function makeProjectOptionKey(project: {
  profileId?: string | null;
  runtimeId?: string | null;
  id?: string | null;
}): string {
  return `${project?.profileId || ""}::${project?.runtimeId || ""}::${project?.id || ""}`;
}

export function compareWorkspaceInboxItems(
  a: WorkspaceInboxTaskItem,
  b: WorkspaceInboxTaskItem,
): number {
  const pa = ATTENTION_PRIORITY[a.derivedStatus] ?? 5;
  const pb = ATTENTION_PRIORITY[b.derivedStatus] ?? 5;
  if (pa !== pb) return pa - pb;

  const ua = Number(a.updatedAt ?? a.task?.updatedAt ?? 0);
  const ub = Number(b.updatedAt ?? b.task?.updatedAt ?? 0);
  if (ub !== ua) return ub - ua;

  const sa = String(a.runtimeId || a.profileId || "");
  const sb = String(b.runtimeId || b.profileId || "");
  if (sa === sb) {
    const ia = Number(a._sourceOrder ?? 0);
    const ib = Number(b._sourceOrder ?? 0);
    if (ia !== ib) return ia - ib;
  } else {
    const cmpScope = sa.localeCompare(sb);
    if (cmpScope !== 0) return cmpScope;
  }

  const cmpProject = String(a.projectId || "").localeCompare(String(b.projectId || ""));
  if (cmpProject !== 0) return cmpProject;
  return String(a.taskId || "").localeCompare(String(b.taskId || ""));
}

export function compareTasksByRecentDesc(
  a: WorkspaceInboxTaskItem,
  b: WorkspaceInboxTaskItem,
): number {
  const ua = Number(a.updatedAt ?? a.task?.updatedAt ?? 0);
  const ub = Number(b.updatedAt ?? b.task?.updatedAt ?? 0);
  if (ub !== ua) return ub - ua;
  return makeTaskIdentityKey(a).localeCompare(makeTaskIdentityKey(b));
}

export interface MergedOnlineWorkspaceInbox {
  attention: WorkspaceInboxTaskItem[];
  running: WorkspaceInboxTaskItem[];
  other: WorkspaceInboxTaskItem[];
  allActive: WorkspaceInboxTaskItem[];
  allTasks: WorkspaceInboxTaskItem[];
  recentTasks: WorkspaceInboxTaskItem[];
  attentionCount: number;
  runningCount: number;
  totalCount: number;
  elicitations: WorkspaceElicitationItem[];
  elicitationsByTask: Map<string, WorkspaceElicitationItem[]>;
}

export function mergeOnlineWorkspaceInbox(
  snapshot: Partial<WorkspaceSnapshot> | null | undefined,
): MergedOnlineWorkspaceInbox {
  const sources = Array.isArray(snapshot?.sources) ? snapshot.sources : [];
  const onlineProfileIds = new Set<string>();
  const sourceByProfile = new Map<string, WorkspaceSourceSnapshot>();

  for (const s of sources) {
    sourceByProfile.set(s.profileId, s);
    if (s.status === "online" && !s.stale) {
      onlineProfileIds.add(s.profileId);
    }
  }

  const attention: WorkspaceInboxTaskItem[] = [];
  const running: WorkspaceInboxTaskItem[] = [];
  const other: WorkspaceInboxTaskItem[] = [];
  const seenTasks = new Set<string>();
  const elicitations: WorkspaceElicitationItem[] = [];
  const seenElicits = new Set<string>();
  const elicitationsByTask = new Map<string, WorkspaceElicitationItem[]>();

  const addElicitation = (
    el: WorkspaceElicitationItem | null | undefined,
    source?: WorkspaceSourceSnapshot,
  ) => {
    if (!el) return;
    const profileId = el.profileId || source?.profileId || "";
    if (sources.length > 0 && profileId && !onlineProfileIds.has(profileId)) return;
    const normalized: WorkspaceElicitationItem = {
      ...el,
      profileId,
      runtimeId: el.runtimeId ?? source?.runtimeId ?? null,
      profileName: el.profileName || source?.name || profileId || "未知设备",
      generation: el.generation ?? source?.generation ?? null,
    };
    const key = makeElicitationKey(normalized);
    if (seenElicits.has(key)) return;
    seenElicits.add(key);
    elicitations.push(normalized);
    const taskKey = makeTaskIdentityKey(normalized);
    const bucket = elicitationsByTask.get(taskKey);
    if (bucket) bucket.push(normalized);
    else elicitationsByTask.set(taskKey, [normalized]);
  };

  const addTaskItem = (
    item: WorkspaceInboxTaskItem | null | undefined,
    source: WorkspaceSourceSnapshot | undefined,
    sourceOrder: number,
    bucketHint: "attention" | "running" | "open",
  ) => {
    if (!item) return;
    const profileId = item.profileId || source?.profileId || "";
    if (sources.length > 0 && profileId && !onlineProfileIds.has(profileId)) return;
    const taskId = item.taskId || item.task?.id || item.id || "";
    if (!taskId) return;
    const isGeneral = Boolean(item.isGeneral || item.projectId === "__general__");
    const derivedStatus =
      item.derivedStatus ||
      item.task?.derivedStatus ||
      (bucketHint === "running"
        ? "running"
        : bucketHint === "attention"
          ? "needs_attention"
          : "idle");
    if (derivedStatus === "closed") return;

    const normalized: WorkspaceInboxTaskItem = {
      ...item,
      profileId,
      runtimeId: item.runtimeId ?? source?.runtimeId ?? null,
      profileName: item.profileName || source?.name || profileId || "未知设备",
      generation: item.generation ?? source?.generation ?? null,
      projectId: item.projectId || (isGeneral ? "__general__" : ""),
      isGeneral,
      taskId,
      title: item.title || item.task?.title || taskId,
      projectName: item.projectName || (isGeneral ? "通用对话" : item.projectId || "未命名项目"),
      updatedAt: Number(item.updatedAt ?? item.task?.updatedAt ?? 0),
      derivedStatus,
      isRunning: Boolean(item.isRunning || derivedStatus === "running" || bucketHint === "running"),
      _sourceOrder: sourceOrder,
    };
    const key = makeTaskIdentityKey(normalized);
    if (seenTasks.has(key)) return;
    seenTasks.add(key);

    const hasElicit =
      (normalized.waitingElicitationCount ?? 0) > 0 || (elicitationsByTask.get(key)?.length ?? 0) > 0;

    if (
      bucketHint === "attention" ||
      isAttentionStatus(normalized.derivedStatus) ||
      hasElicit ||
      Boolean(normalized.attentionReason)
    ) {
      attention.push(normalized);
    } else if (bucketHint === "running" || normalized.isRunning || normalized.derivedStatus === "running") {
      running.push(normalized);
    } else {
      other.push(normalized);
    }
  };

  // Pass 1: collect elicitations first so task bucketing sees live waitingElicitationCount.
  for (const source of sources) {
    if (!onlineProfileIds.has(source.profileId)) continue;
    const srcElicits = Array.isArray(source.elicitations) ? source.elicitations : [];
    for (const el of srcElicits) {
      addElicitation(el, source);
    }
  }
  if (Array.isArray(snapshot?.mergedElicitations)) {
    for (const el of snapshot.mergedElicitations) {
      addElicitation(el, sourceByProfile.get(el.profileId));
    }
  }

  // Pass 2: collect attention & running items first so richer inbox metadata wins on dedup.
  for (const source of sources) {
    if (!onlineProfileIds.has(source.profileId)) continue;
    const srcAtt = Array.isArray(source.inbox?.attention) ? source.inbox.attention : [];
    srcAtt.forEach((item, idx) => addTaskItem(item, source, idx, "attention"));
    const srcRun = Array.isArray(source.inbox?.running) ? source.inbox.running : [];
    srcRun.forEach((item, idx) => addTaskItem(item, source, srcAtt.length + idx, "running"));
  }
  if (Array.isArray(snapshot?.mergedAttention)) {
    snapshot.mergedAttention.forEach((item, idx) => {
      addTaskItem(item, sourceByProfile.get(item.profileId), idx, "attention");
    });
  }
  if (Array.isArray(snapshot?.mergedRunning)) {
    snapshot.mergedRunning.forEach((item, idx) => {
      addTaskItem(item, sourceByProfile.get(item.profileId), idx, "running");
    });
  }

  // Pass 3: collect all open tasks (project tasks + general conversations) from tasks & mergedTasks.
  for (const source of sources) {
    if (!onlineProfileIds.has(source.profileId)) continue;
    const srcTasks = Array.isArray(source.tasks) ? source.tasks : [];
    srcTasks.forEach((item, idx) => addTaskItem(item, source, idx, "open"));
  }
  if (Array.isArray(snapshot?.mergedTasks)) {
    snapshot.mergedTasks.forEach((item, idx) => {
      addTaskItem(item, sourceByProfile.get(item.profileId), idx, "open");
    });
  }

  attention.sort(compareWorkspaceInboxItems);
  running.sort(compareWorkspaceInboxItems);
  other.sort(compareTasksByRecentDesc);
  const recentTasks = [...running, ...other].sort(compareTasksByRecentDesc);
  const allTasks = [...attention, ...running, ...other];
  elicitations.sort((a, b) => {
    const ca = Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0);
    if (ca !== 0) return ca;
    return makeElicitationKey(a).localeCompare(makeElicitationKey(b));
  });

  return {
    attention,
    running,
    other,
    allActive: [...attention, ...running],
    allTasks,
    recentTasks,
    attentionCount: attention.length,
    runningCount: running.length,
    totalCount: allTasks.length,
    elicitations,
    elicitationsByTask,
  };
}

export interface NormalizedProjectRow {
  profileId: string;
  runtimeId?: string | null;
  profileName: string;
  deviceStatus: ConnectionStatus;
  lastSeenAt?: number | null;
  id: string;
  name: string;
  root: string;
  isGeneral: boolean;
  isGitRepo: boolean;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  online: boolean;
  stale: boolean;
}

export function buildWorkspaceProjectRows(
  snapshot: Partial<WorkspaceSnapshot> | null | undefined,
): NormalizedProjectRow[] {
  const sources = Array.isArray(snapshot?.sources) ? snapshot.sources : [];
  const rows: NormalizedProjectRow[] = [];
  for (const source of sources) {
    const sourceOnline = source.status === "online" && !source.stale;
    const projects = Array.isArray(source.projects) ? source.projects : [];
    for (const p of projects) {
      const isStale = !sourceOnline || Boolean(p.stale) || p.online === false;
      rows.push({
        profileId: p.profileId || source.profileId,
        runtimeId: p.runtimeId ?? source.runtimeId ?? null,
        profileName: p.profileName || source.name,
        deviceStatus: source.status,
        lastSeenAt: source.lastSeenAt ?? null,
        id: p.id,
        name: p.name || (p.isGeneral || p.id === "__general__" ? "通用会话" : p.id),
        root: p.root || "",
        isGeneral: Boolean(p.isGeneral || p.id === "__general__"),
        isGitRepo: Boolean(p.isGitRepo),
        openCount: isStale ? 0 : Number(p.openCount ?? 0),
        attentionCount: isStale ? 0 : Number(p.attentionCount ?? 0),
        runningCount: isStale ? 0 : Number(p.runningCount ?? 0),
        online: !isStale,
        stale: isStale,
      });
    }
  }
  rows.sort((a, b) => {
    if (a.stale !== b.stale) return a.stale ? 1 : -1;
    if (b.attentionCount !== a.attentionCount) return b.attentionCount - a.attentionCount;
    if (b.runningCount !== a.runningCount) return b.runningCount - a.runningCount;
    if (a.isGeneral !== b.isGeneral) return a.isGeneral ? -1 : 1;
    const cmpName = String(a.name).localeCompare(String(b.name), "zh-CN");
    if (cmpName !== 0) return cmpName;
    return String(a.profileName).localeCompare(String(b.profileName), "zh-CN");
  });
  return rows;
}

export function normalizeSettingsSection(raw: string | null | undefined): SettingsSection {
  const clean = raw?.trim().toLowerCase();
  if (clean === "connections" || clean === "devices" || clean === "nodes") return "connections";
  if (clean === "channels") return "channels";
  if (clean === "models" || clean === "cli") return "models";
  if (clean === "mcp") return "mcp";
  if (clean === "projects" || clean === "workspace") return "projects";
  return "general";
}

export function normalizeRouteMode(_raw: string | null | undefined): BridgeRouteMode {
  return "local";
}

export function pickDefaultDeviceProjectId(
  source: Pick<WorkspaceSourceSnapshot, "projects"> | null | undefined,
  preferredProjectId?: string | null,
): string | null {
  const projects = Array.isArray(source?.projects) ? source.projects : [];
  if (preferredProjectId) {
    return preferredProjectId;
  }
  const firstRepo = projects.find((p) => !p.isGeneral && p.id !== "__general__" && !p.stale && p.online !== false);
  if (firstRepo) return firstRepo.id;
  const general = projects.find((p) => (p.isGeneral || p.id === "__general__") && !p.stale && p.online !== false);
  if (general) return general.id;
  return projects[0]?.id ?? null;
}

export type ResolvedNavigateCommand =
  | { kind: "inbox" }
  | { kind: "new-task" }
  | { kind: "settings"; section: SettingsSection }
  | {
      kind: "workspace";
      profileId: string;
      mode: BridgeRouteMode;
      projectId: string | null;
      taskId: string | null;
      resolvedBridge?: {
        runtimeId: string | null;
        generation: number;
        apiBaseUrl: string;
      };
    };

export function resolveNavigatePayload(
  payload: NavigatePayload | null | undefined,
): ResolvedNavigateCommand | null {
  if (!payload || typeof payload !== "object") return null;
  const view = payload.view?.trim().toLowerCase() ?? "";
  if (view === "inbox") return { kind: "inbox" };
  if (view === "new-task") return { kind: "new-task" };
  if (view === "devices") return { kind: "settings", section: "connections" };
  if (view === "settings") {
    return { kind: "settings", section: normalizeSettingsSection(payload.settingsSection) };
  }
  const profileId = payload.profileId?.trim() || "";
  if (view === "workspace" || profileId) {
    if (!profileId) return null;
    const apiBaseUrl = payload.apiBaseUrl?.trim() || "";
    const generation =
      typeof payload.generation === "number" && Number.isFinite(payload.generation)
        ? payload.generation
        : 1;
    return {
      kind: "workspace",
      profileId,
      mode: normalizeRouteMode(payload.mode),
      projectId: payload.project?.trim() || null,
      taskId: payload.task?.trim() || null,
      ...(apiBaseUrl
        ? {
            resolvedBridge: {
              runtimeId: payload.runtimeId?.trim() || null,
              generation,
              apiBaseUrl,
            },
          }
        : {}),
    };
  }
  return null;
}

export type WorkspaceFallbackState =
  | {
      kind: "bootstrapping";
      message: string;
      isConnectingDevices: boolean;
    }
  | {
      kind: "error";
      message: string;
    }
  | {
      kind: "offline";
      sources: WorkspaceSourceSnapshot[];
      hasOnlineOpenFailure: boolean;
    }
  | {
      kind: "empty";
      unjoinedProfiles: HubProfileView[];
      hasProfiles: boolean;
    };

export function resolveWorkspaceFallbackState(input: {
  bootstrapped: boolean;
  oobState: OobStateSnapshot;
  profiles: readonly HubProfileView[];
  sources: readonly WorkspaceSourceSnapshot[];
  unjoinedProfiles: readonly HubProfileView[];
  openingWorkspace?: boolean;
  hasUntriedOnlineSource?: boolean;
}): WorkspaceFallbackState {
  const {
    bootstrapped,
    oobState,
    profiles,
    sources,
    unjoinedProfiles,
    openingWorkspace = false,
    hasUntriedOnlineSource = false,
  } = input;

  if (!bootstrapped) {
    return {
      kind: "bootstrapping",
      message: oobState.message || "正在加载工作空间…",
      isConnectingDevices: false,
    };
  }

  if (oobState.state === "bootstrapping" && sources.length === 0) {
    return {
      kind: "bootstrapping",
      message: oobState.message || "正在启动本机 Mangosteen 服务…",
      isConnectingDevices: false,
    };
  }

  if (oobState.state === "error" && sources.length === 0 && profiles.length === 0) {
    return {
      kind: "error",
      message: oobState.message || "请检查默认本地端口是否被占用，然后点击重试。",
    };
  }

  if (sources.length > 0) {
    if (openingWorkspace || hasUntriedOnlineSource) {
      return {
        kind: "bootstrapping",
        message: "正在打开设备工作空间…",
        isConnectingDevices: true,
      };
    }
    if (sources.some((s) => s.status === "connecting")) {
      return {
        kind: "bootstrapping",
        message: "正在连接工作空间设备…",
        isConnectingDevices: true,
      };
    }
    return {
      kind: "offline",
      sources: [...sources],
      hasOnlineOpenFailure: sources.some((s) => s.status === "online" && !s.stale),
    };
  }

  return {
    kind: "empty",
    unjoinedProfiles: [...unjoinedProfiles],
    hasProfiles: profiles.length > 0,
  };
}

export function isLocalHostProfileKind(kind?: HubProfileKind | string | null): boolean {
  return kind === "local_mac" || kind === "local_windows";
}

export function sourceSupportsGeneralWorkspace(
  source: Pick<WorkspaceSourceSnapshot, "projects">,
): boolean {
  return source.projects.some((p) => p.isGeneral || p.id === "__general__");
}

/**
 * Resolves the single execution device for new general conversations among online
 * devices that actually expose a general workspace (excluding `--single` Hubs):
 * 1. Explicit `preferredProfileId` (if online & supports general)
 * 2. Online local host device (`local_mac` / `local_windows`)
 * 3. First online joined device supporting general
 */
export function resolveGeneralChatTargetSource(
  sources: readonly WorkspaceSourceSnapshot[],
  preferredProfileId?: string | null,
): WorkspaceSourceSnapshot | null {
  const online = sources.filter(
    (s) => s.status === "online" && !s.stale && sourceSupportsGeneralWorkspace(s),
  );
  if (online.length === 0) return null;
  const preferred = preferredProfileId?.trim();
  if (preferred) {
    const matched = online.find((s) => s.profileId === preferred);
    if (matched) return matched;
  }
  const localHost = online.find((s) => isLocalHostProfileKind(s.kind));
  if (localHost) return localHost;
  return online[0] ?? null;
}

/**
 * Picks the single general-conversation option for QuickBar using the same priority:
 * explicit preferred device (online) -> online local host -> first online general option -> first offline fallback.
 */
export function resolveQuickBarGeneralOption(
  projects: readonly QuickProjectOption[],
  preferredProfileId?: string | null,
): QuickProjectOption | null {
  const generalOptions = projects.filter((p) => p.isGeneral || p.id === "__general__");
  if (generalOptions.length === 0) return null;
  const online = generalOptions.filter((p) => p.online && !p.stale);
  if (online.length === 0) return generalOptions[0] ?? null;
  const preferred = preferredProfileId?.trim();
  if (preferred) {
    const matched = online.find((p) => p.profileId === preferred);
    if (matched) return matched;
  }
  const localHost = online.find((p) => Boolean(p.isLocalHost));
  if (localHost) return localHost;
  return online[0] ?? null;
}
