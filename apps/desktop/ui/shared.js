(() => {
  const THEME_STORAGE_KEY = "mgs.theme";
  const DARK_QUERY = "(prefers-color-scheme: dark)";

  function parseThemeMode(raw) {
    return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
  }

  function readThemeMode() {
    try {
      return parseThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
      return "system";
    }
  }

  function getSystemTheme() {
    try {
      return window.matchMedia && window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
    } catch {
      return "light";
    }
  }

  function resolveTheme(mode) {
    return mode === "light" || mode === "dark" ? mode : getSystemTheme();
  }

  const themeListeners = new Set();

  function applyTheme(modeOverride) {
    const mode = modeOverride ? parseThemeMode(modeOverride) : readThemeMode();
    const resolved = resolveTheme(mode);
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.setAttribute("data-theme", resolved);
      document.documentElement.setAttribute("data-theme-mode", mode);
      document.documentElement.classList.toggle("dark", resolved === "dark");
    }
    for (const fn of themeListeners) {
      try {
        fn({ mode, resolved });
      } catch {
        // Ignore listener error.
      }
    }
    return { mode, resolved };
  }

  function setThemeMode(mode) {
    const clean = parseThemeMode(mode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, clean);
    } catch {
      // Ignore restricted storage.
    }
    return applyTheme(clean);
  }

  function cycleThemeMode() {
    const cur = readThemeMode();
    const next = cur === "system" ? "light" : cur === "light" ? "dark" : "system";
    return setThemeMode(next);
  }

  function getThemeLabel(mode) {
    if (mode === "light") return "浅色";
    if (mode === "dark") return "深色";
    return "跟随系统";
  }

  // Apply pre-paint immediately when loaded in <head>.
  applyTheme();

  if (typeof window !== "undefined") {
    try {
      const mql = window.matchMedia && window.matchMedia(DARK_QUERY);
      if (mql) {
        const onMediaChange = () => {
          if (readThemeMode() === "system") applyTheme("system");
        };
        if (typeof mql.addEventListener === "function") {
          mql.addEventListener("change", onMediaChange);
        } else if (typeof mql.addListener === "function") {
          mql.addListener(onMediaChange);
        }
      }
    } catch {
      // Ignore matchMedia errors.
    }

    window.addEventListener("storage", (event) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) {
        applyTheme();
      }
    });
  }

  const ATTENTION_PRIORITY = {
    needs_attention: 0,
    checks_failed: 1,
    review_concern: 2,
    ready_to_deliver: 3,
    running: 4,
    idle: 5,
    closed: 6,
  };

  function isAttentionStatus(status) {
    return (
      status === "needs_attention" ||
      status === "checks_failed" ||
      status === "review_concern" ||
      status === "ready_to_deliver"
    );
  }

  function taskStatusMeta(status) {
    switch (status) {
      case "needs_attention":
        return { label: "等待确认", icon: "!", tone: "warn", priority: 0 };
      case "checks_failed":
        return { label: "检查失败", icon: "×", tone: "err", priority: 1 };
      case "review_concern":
        return { label: "评审关注", icon: "?", tone: "warn", priority: 2 };
      case "ready_to_deliver":
        return { label: "待交付", icon: "✓", tone: "ok", priority: 3 };
      case "running":
        return { label: "运行中", icon: "●", tone: "info", priority: 4 };
      case "closed":
        return { label: "已关闭", icon: "–", tone: "muted", priority: 6 };
      default:
        return { label: "空闲", icon: "○", tone: "muted", priority: 5 };
    }
  }

  function connectionStatusMeta(status) {
    switch (status) {
      case "online":
        return { label: "在线", tone: "ok" };
      case "connecting":
        return { label: "连接中", tone: "info" };
      case "auth_required":
        return { label: "需认证", tone: "warn" };
      case "identity_mismatch":
        return { label: "身份冲突", tone: "err" };
      case "upgrade_required":
        return { label: "需升级", tone: "warn" };
      case "offline":
        return { label: "离线", tone: "err" };
      case "idle":
        return { label: "未连接", tone: "muted" };
      default:
        return { label: "未知", tone: "muted" };
    }
  }

  function viaLabel(via) {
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

  function localServiceMeta(info, source) {
    const state = info?.state || "unknown";
    const version = info?.version || source?.hubVersion || null;
    const pid = typeof info?.pid === "number" ? info.pid : null;
    let label = "未知";
    let tone = "muted";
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
    const parts = [];
    if (info?.detail) parts.push(info.detail);
    if (pid) parts.push(`PID ${pid}`);
    if (source?.runtimeId) parts.push(`runtime ${shortId(source.runtimeId)}`);
    return { label, tone, detail: parts.join(" · ") || "等待状态探测" };
  }

  function directStatusMeta(info, source) {
    const state = info?.state || source?.status || "offline";
    const base = connectionStatusMeta(state);
    const via = viaLabel(info?.via);
    let label = base.label;
    if (state === "online") label = `已直连（${via}）`;
    else if (state === "connecting") label = `连接中（${via}）`;
    else if (state === "offline") label = `未连通（${via}）`;
    const parts = [];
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

  function isLoopbackHostname(rawHost) {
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

  function isInsecurePlaintextLanUrl(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) return false;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    const proto = parsed.protocol.toLowerCase();
    if (proto !== "http:" && proto !== "ws:") return false;
    return !isLoopbackHostname(parsed.hostname);
  }

  function isMobileExportConfigured(info) {
    if (!info || typeof info !== "object") return false;
    if (info.configured === true) return true;
    if (info.enabled === true) return true;
    if (info.state === "connected" || info.state === "disconnected") return true;
    return Boolean(String(info.hubUrl || "").trim() && String(info.nodeId || "").trim());
  }

  function parsePortOrDefault(raw, fallback) {
    const n = Number.parseInt(String(raw ?? "").trim(), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    return fallback;
  }

  function buildSshForwardInput(opts) {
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

  function formatProvisionSummary(res, contextLabel) {
    const provision = res?.provision || {};
    const profile = res?.profile || null;
    const keepaliveStatus = res?.keepaliveStatus || null;
    const keepaliveError = res?.keepaliveError || null;

    const items = [];
    if (provision.version) {
      items.push({
        label: "Runtime 版本",
        value: `v${provision.version}${provision.upgradedBinary ? "（已安装/升级）" : "（已是最新）"}`,
        tone: "ok",
      });
    } else if (provision.upgradedBinary) {
      items.push({ label: "Runtime 二进制", value: "已安装 / 升级", tone: "ok" });
    }

    if (provision.migratedLegacyNode) {
      items.push({
        label: "旧节点迁移",
        value: "已安全停卸旧 mgs node 并保留共享凭据",
        tone: "ok",
      });
    }

    if (provision.backupDir) {
      items.push({
        label: "配置备份目录",
        value: String(provision.backupDir),
        mono: true,
      });
    }

    if (provision.mobileExportEnabled) {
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
        value: keepaliveStatus.taskName
          ? `已开启（${keepaliveStatus.taskName}）`
          : "已开启",
        tone: "ok",
      });
    }

    const title = contextLabel || (provision.migratedLegacyNode
      ? "Runtime 安装与旧节点迁移完成"
      : provision.upgradedBinary
        ? "Runtime 升级完成"
        : "Runtime 已就绪");

    return {
      title,
      items,
      warning: keepaliveError ? `保活提示（非致命）：${keepaliveError}` : null,
    };
  }

  function classifyMigrationError(err) {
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
        hint: "请点击「配置共享入口」填写手机入口 Hub 地址、节点 ID 与节点令牌（或配置 SSH 加密转发）。",
        raw,
        isActiveTaskBlock: false,
        isInsecureLanBlock: false,
        isSourceInstallBlock: false,
        isMissingClientConfig: true,
      };
    }

    return {
      headline: raw || "操作失败",
      hint: "请展开下方日志查看详细输出并排查后重试。",
      raw,
      isActiveTaskBlock: false,
      isInsecureLanBlock: false,
      isSourceInstallBlock: false,
      isMissingClientConfig: false,
    };
  }

  function mobileExportMeta(info) {
    const state = info?.state || "unknown";
    const configured = isMobileExportConfigured(info);
    const enabled = Boolean(info?.enabled || state === "connected" || state === "disconnected");
    let label = "状态未知";
    let tone = "muted";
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

  function keepaliveMeta(info, source) {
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

  function profileKindLabel(profile) {
    if (!profile) return "";
    if (profile.kind === "local_mac") return "本机";
    if (profile.kind === "local_wsl") {
      return profile.wslDistro ? `WSL2 · ${profile.wslDistro}` : "WSL2";
    }
    if (profile.kind === "remote_ssh") {
      return profile.useSshTunnel ? "SSH 隧道" : "SSH";
    }
    return "已有服务";
  }

  function shortId(value) {
    const s = String(value || "").trim();
    if (!s) return "";
    return s.length > 8 ? s.slice(0, 8) : s;
  }

  function formatRelativeTime(ts) {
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

  function formatDateTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "";
    try {
      return new Date(n).toLocaleString("zh-CN");
    } catch {
      return "";
    }
  }

  function isTimeoutError(err) {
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

  function isConflictError(err) {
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

  function formatAnswerOutcome(res, err) {
    if (err) {
      if (isConflictError(err)) {
        return {
          kind: "conflict",
          tone: "info",
          bannerText: "已处理，已刷新",
        };
      }
      if (isTimeoutError(err)) {
        return {
          kind: "timeout",
          tone: "warn",
          bannerText: "结果未知，请刷新确认",
        };
      }
      return {
        kind: "error",
        tone: "err",
        bannerText: String(err),
      };
    }
    if (res && res.conflict) {
      return {
        kind: "conflict",
        tone: "info",
        bannerText: res.message && res.message.includes("已处理，已刷新")
          ? res.message
          : "已处理，已刷新（该确认项已在其他端处理）",
      };
    }
    if (res && res.unknownOutcome) {
      return {
        kind: "timeout",
        tone: "warn",
        bannerText: res.message && res.message.includes("结果未知，请刷新确认")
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

  function extractQuickElicitationChoices(item) {
    const fields = Array.isArray(item?.fields) ? item.fields : [];
    if (item?.mode === "url") {
      return { simple: false };
    }
    if (fields.length === 0) {
      return { simple: true, kind: "confirm" };
    }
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

  function makeTaskIdentityKey(item) {
    const scope = item?.runtimeId || item?.profileId || "unknown";
    const projectId = item?.projectId || "";
    const taskId = item?.taskId || item?.id || "";
    return `${scope}::${projectId}::${taskId}`;
  }

  function makeElicitationKey(item) {
    const scope = item?.runtimeId || item?.profileId || "unknown";
    return `${scope}::${item?.runId || ""}::${item?.elicitationId || ""}`;
  }

  function makeProjectOptionKey(project) {
    return `${project?.profileId || ""}::${project?.runtimeId || ""}::${project?.id || ""}`;
  }

  function compareWorkspaceInboxItems(a, b) {
    const pa = ATTENTION_PRIORITY[a.derivedStatus] ?? 5;
    const pb = ATTENTION_PRIORITY[b.derivedStatus] ?? 5;
    if (pa !== pb) return pa - pb;

    const ua = Number(a.updatedAt ?? a.task?.updatedAt ?? 0);
    const ub = Number(b.updatedAt ?? b.task?.updatedAt ?? 0);
    if (ub !== ua) return ub - ua;

    // Equal score: preserve intra-device order on the same device; deterministic tie-break across devices.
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

  /**
   * Merges per-source triage across ONLINE (non-stale) sources only.
   * Offline/stale sources are strictly excluded from live attention/running counts and inbox items.
   */
  function mergeOnlineWorkspaceInbox(snapshot) {
    const sources = Array.isArray(snapshot?.sources) ? snapshot.sources : [];
    const onlineProfileIds = new Set();
    const sourceByProfile = new Map();

    for (const s of sources) {
      sourceByProfile.set(s.profileId, s);
      if (s.status === "online" && !s.stale) {
        onlineProfileIds.add(s.profileId);
      }
    }

    const attention = [];
    const running = [];
    const seenTasks = new Set();
    const elicitations = [];
    const seenElicits = new Set();
    const elicitationsByTask = new Map();

    const addElicitation = (el, source) => {
      if (!el) return;
      const profileId = el.profileId || source?.profileId || "";
      if (sources.length > 0 && profileId && !onlineProfileIds.has(profileId)) return;
      const normalized = {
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

    const addTaskItem = (item, source, sourceOrder, bucketHint) => {
      if (!item) return;
      const profileId = item.profileId || source?.profileId || "";
      if (sources.length > 0 && profileId && !onlineProfileIds.has(profileId)) return;
      const taskId = item.taskId || item.task?.id || item.id || "";
      if (!taskId) return;
      const normalized = {
        ...item,
        profileId,
        runtimeId: item.runtimeId ?? source?.runtimeId ?? null,
        profileName: item.profileName || source?.name || profileId || "未知设备",
        generation: item.generation ?? source?.generation ?? null,
        taskId,
        title: item.title || item.task?.title || taskId,
        projectName: item.projectName || (item.isGeneral ? "通用对话" : item.projectId || "未命名项目"),
        updatedAt: Number(item.updatedAt ?? item.task?.updatedAt ?? 0),
        derivedStatus: item.derivedStatus || item.task?.derivedStatus || (bucketHint === "running" ? "running" : "needs_attention"),
        _sourceOrder: sourceOrder,
      };
      const key = makeTaskIdentityKey(normalized);
      if (seenTasks.has(key)) return;
      seenTasks.add(key);

      if (bucketHint === "attention" || isAttentionStatus(normalized.derivedStatus)) {
        attention.push(normalized);
      } else if (bucketHint === "running" || normalized.isRunning || normalized.derivedStatus === "running") {
        running.push(normalized);
      }
    };

    // Always prefer per-source triage so intra-device order is preserved accurately.
    for (const source of sources) {
      if (!onlineProfileIds.has(source.profileId)) continue;
      const srcElicits = Array.isArray(source.elicitations) ? source.elicitations : [];
      for (const el of srcElicits) {
        addElicitation(el, source);
      }
      const srcAtt = Array.isArray(source.inbox?.attention) ? source.inbox.attention : [];
      srcAtt.forEach((item, idx) => addTaskItem(item, source, idx, "attention"));
      const srcRun = Array.isArray(source.inbox?.running) ? source.inbox.running : [];
      srcRun.forEach((item, idx) => addTaskItem(item, source, srcAtt.length + idx, "running"));
    }

    // Fallback/supplement with top-level merged arrays if present (filtered strictly to online sources).
    if (Array.isArray(snapshot?.mergedElicitations)) {
      for (const el of snapshot.mergedElicitations) {
        addElicitation(el, sourceByProfile.get(el.profileId));
      }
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

    attention.sort(compareWorkspaceInboxItems);
    running.sort(compareWorkspaceInboxItems);
    elicitations.sort((a, b) => {
      const ca = Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0);
      if (ca !== 0) return ca;
      return makeElicitationKey(a).localeCompare(makeElicitationKey(b));
    });

    return {
      attention,
      running,
      allActive: [...attention, ...running],
      attentionCount: attention.length,
      runningCount: running.length,
      elicitations,
      elicitationsByTask,
    };
  }

  /**
   * Builds normalized project rows across all joined sources, including each device's __general__.
   * Offline sources preserve last-seen project names marked stale ("已过期") and excluded from live counts.
   */
  function buildWorkspaceProjectRows(snapshot) {
    const sources = Array.isArray(snapshot?.sources) ? snapshot.sources : [];
    const rows = [];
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
          name: p.name || (p.isGeneral || p.id === "__general__" ? "通用对话" : p.id),
          root: p.root || "",
          isGeneral: Boolean(p.isGeneral || p.id === "__general__"),
          openCount: isStale ? 0 : Number(p.openCount ?? 0),
          attentionCount: isStale ? 0 : Number(p.attentionCount ?? 0),
          runningCount: isStale ? 0 : Number(p.runningCount ?? 0),
          online: !isStale,
          stale: isStale,
        });
      }
    }
    // Sort: online first, then attention desc, then running desc, then general/name, then device name.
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

  const api = {
    theme: {
      getMode: readThemeMode,
      setMode: setThemeMode,
      cycleMode: cycleThemeMode,
      getLabel: getThemeLabel,
      apply: applyTheme,
      subscribe(fn) {
        themeListeners.add(fn);
        return () => themeListeners.delete(fn);
      },
    },
    ATTENTION_PRIORITY,
    isAttentionStatus,
    taskStatusMeta,
    connectionStatusMeta,
    localServiceMeta,
    directStatusMeta,
    mobileExportMeta,
    keepaliveMeta,
    isLoopbackHostname,
    isInsecurePlaintextLanUrl,
    isMobileExportConfigured,
    parsePortOrDefault,
    buildSshForwardInput,
    formatProvisionSummary,
    classifyMigrationError,
    profileKindLabel,
    shortId,
    formatRelativeTime,
    formatDateTime,
    isTimeoutError,
    isConflictError,
    formatAnswerOutcome,
    extractQuickElicitationChoices,
    makeTaskIdentityKey,
    makeElicitationKey,
    makeProjectOptionKey,
    compareWorkspaceInboxItems,
    mergeOnlineWorkspaceInbox,
    buildWorkspaceProjectRows,
  };

  if (typeof window !== "undefined") {
    window.MgsDesktopUI = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
