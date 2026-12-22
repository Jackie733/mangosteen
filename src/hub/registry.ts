import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson, canonicalRoot, readJsonStrict } from "../core/fs.ts";
import { isGeneralWorkspacePath } from "../core/general_workspace.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import { GENERAL_WORKSPACE_ID, MANGOSTEEN_DIR, type OutputLanguage, type RunBillingMode } from "../core/types.ts";
import { isSafeText } from "../core/validate.ts";
import {
  type BrowseEntry,
  type DaemonInfo,
  type HubConfig,
  type HubModelVisibilityConfig,
  type HubNotificationsConfig,
  type HubObservabilityConfig,
  type HubProjectEntry,
  type HubSandboxConfig,
  type HubTerminalConfig,
  type ModelPriceOverride,
  type HubFeishuConfig,
} from "./types.ts";
import { normalizeModelVisibilityConfig } from "./model_visibility.ts";
import { parseScopedProjectId } from "./nodes/types.ts";

export function resolveHubDir(): string {
  const custom = process.env.MANGOSTEEN_HUB_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), ".mangosteen-hub");
}

export function hubConfigPath(): string {
  return path.join(resolveHubDir(), "hub.json");
}

export function daemonInfoPath(): string {
  return path.join(resolveHubDir(), "daemon.json");
}

export function hubLogPath(): string {
  return path.join(resolveHubDir(), "hub.log");
}

function ensureHubDir(): string {
  const dir = resolveHubDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function projectIdForRoot(canonical: string): string {
  const slug = path.basename(canonical).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "repo";
  const hash = createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

export function defaultHubConfig(): HubConfig {
  return {
    schemaVersion: 1,
    activeProjectId: null,
    projects: [],
    outputLanguage: DEFAULT_OUTPUT_LANGUAGE,
  };
}

interface HubConfigCacheEntry {
  filePath: string;
  sig: string;
  config: HubConfig;
  byRoot: Map<string, HubProjectEntry>;
}

let hubConfigCache: HubConfigCacheEntry | null = null;

function cloneHubConfig(config: HubConfig): HubConfig {
  return {
    schemaVersion: 1,
    activeProjectId: config.activeProjectId,
    projects: config.projects.map((p) => ({ ...p })),
    outputLanguage: config.outputLanguage,
    ...(config.modelVisibility ? { modelVisibility: structuredClone(config.modelVisibility) } : {}),
    ...(config.notifications ? { notifications: { ...config.notifications } } : {}),
    ...(config.terminal ? { terminal: { ...config.terminal } } : {}),
    ...(config.sandbox
      ? {
          sandbox: {
            ...(config.sandbox.extraEnvAllowlist
              ? { extraEnvAllowlist: [...config.sandbox.extraEnvAllowlist] }
              : {}),
          },
        }
      : {}),
    ...(config.feishu ? { feishu: { ...config.feishu } } : {}),
    ...(config.observability ? { observability: structuredClone(config.observability) } : {}),
  };
}

function buildHubConfigCacheEntry(filePath: string, sig: string, config: HubConfig): HubConfigCacheEntry {
  const byRoot = new Map<string, HubProjectEntry>();
  for (const p of config.projects) {
    byRoot.set(p.root, p);
  }
  return { filePath, sig, config, byRoot };
}

function readHubConfigEntry(): HubConfigCacheEntry {
  const filePath = hubConfigPath();
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    hubConfigCache = null;
    return buildHubConfigCacheEntry(filePath, "", defaultHubConfig());
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (hubConfigCache && hubConfigCache.filePath === filePath && hubConfigCache.sig === sig) {
    return hubConfigCache;
  }
  try {
    const raw = readJsonStrict<Record<string, unknown>>(filePath, 256 * 1024);
    const projectsRaw = Array.isArray(raw.projects) ? raw.projects : [];
    const projects: HubProjectEntry[] = [];
    const seenKeys = new Set<string>();
    for (const p of projectsRaw) {
      if (!p || typeof p !== "object") continue;
      const obj = p as Record<string, unknown>;
      if (typeof obj.id !== "string" || typeof obj.root !== "string") continue;
      if (obj.id === GENERAL_WORKSPACE_ID) continue;
      if (obj.nodeId !== undefined && obj.nodeId !== "local") continue;
      let root: string;
      try {
        root = canonicalRoot(obj.root);
      } catch {
        continue;
      }
      if (isGeneralWorkspacePath(root)) continue;
      if (seenKeys.has(root)) continue;
      seenKeys.add(root);
      const pinned = obj.pinned === true ? true : undefined;
      projects.push({
        id: obj.id,
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : path.basename(root),
        root,
        addedAt: typeof obj.addedAt === "number" ? obj.addedAt : Date.now(),
        lastOpenedAt: typeof obj.lastOpenedAt === "number" ? obj.lastOpenedAt : Date.now(),
        ...(pinned ? { pinned: true } : {}),
      });
    }

    const activeId =
      raw.activeProjectId === GENERAL_WORKSPACE_ID
        ? GENERAL_WORKSPACE_ID
        : typeof raw.activeProjectId === "string" &&
            (projects.some((p) => p.id === raw.activeProjectId) || parseScopedProjectId(raw.activeProjectId).isRemote)
          ? raw.activeProjectId
          : (projects[0]?.id ?? null);

    const outputLanguage = normalizeOutputLanguage(raw.outputLanguage) ?? DEFAULT_OUTPUT_LANGUAGE;
    const modelVisibility = normalizeModelVisibilityConfig(raw.modelVisibility);
    const notifications = normalizeNotificationsConfig(raw.notifications);
    const terminal = normalizeTerminalConfig(raw.terminal);
    const sandbox = normalizeSandboxConfig(raw.sandbox);
    const feishu = normalizeFeishuConfig(raw.feishu);
    const observability = normalizeObservabilityConfig(raw.observability);

    const config: HubConfig = {
      schemaVersion: 1,
      activeProjectId: activeId,
      projects,
      outputLanguage,
      ...(modelVisibility ? { modelVisibility } : {}),
      ...(notifications ? { notifications } : {}),
      ...(terminal ? { terminal } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(feishu ? { feishu } : {}),
      ...(observability ? { observability } : {}),
    };
    hubConfigCache = buildHubConfigCacheEntry(filePath, sig, config);
    return hubConfigCache;
  } catch {
    hubConfigCache = null;
    return buildHubConfigCacheEntry(filePath, "", defaultHubConfig());
  }
}

export function readHubConfig(): HubConfig {
  return cloneHubConfig(readHubConfigEntry().config);
}

/** Fast O(1) cached lookup of a registered Hub project by canonical root path. */
export function findHubProjectByRoot(root: string): HubProjectEntry | undefined {
  if (!root) return undefined;
  const entry = readHubConfigEntry();
  const direct = entry.byRoot.get(root);
  if (direct) return direct;
  try {
    return entry.byRoot.get(canonicalRoot(root));
  } catch {
    return undefined;
  }
}

export function findHubProjectIdByRoot(root: string): string | undefined {
  if (root && isGeneralWorkspacePath(root)) return GENERAL_WORKSPACE_ID;
  return findHubProjectByRoot(root)?.id;
}

export function writeHubConfig(config: HubConfig): HubConfig {
  ensureHubDir();
  const filePath = hubConfigPath();
  atomicWriteJson(filePath, config);
  try {
    const st = fs.lstatSync(filePath);
    const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
    hubConfigCache = buildHubConfigCacheEntry(filePath, sig, cloneHubConfig(config));
  } catch {
    hubConfigCache = null;
  }
  return config;
}

export function registerHubProject(
  root: string,
  options: { name?: string; activate?: boolean } = {},
): { config: HubConfig; project: HubProjectEntry } {
  const base = canonicalRoot(root);
  if (isGeneralWorkspacePath(base)) {
    throw new MangosteenError("invalid_input", "不能将内置通用会话目录注册为普通项目");
  }
  const config = readHubConfig();
  const now = Date.now();
  const existingIdx = config.projects.findIndex((p) => p.root === base);

  let project: HubProjectEntry;
  let inferredName = options.name?.trim();
  if (!inferredName) {
    try {
      const projFile = path.join(base, MANGOSTEEN_DIR, "project.json");
      if (fs.existsSync(projFile)) {
        const meta = readJsonStrict<{ name?: string }>(projFile, 64 * 1024);
        if (typeof meta.name === "string" && meta.name.trim()) inferredName = meta.name.trim();
      }
    } catch {
      // Fallback to directory basename.
    }
  }
  if (existingIdx >= 0) {
    const prev = config.projects[existingIdx]!;
    project = {
      ...prev,
      name: inferredName || prev.name,
      lastOpenedAt: now,
    };
    config.projects[existingIdx] = project;
  } else {
    project = {
      id: projectIdForRoot(base),
      name: inferredName || path.basename(base) || "project",
      root: base,
      addedAt: now,
      lastOpenedAt: now,
    };
    config.projects.unshift(project);
  }

  if (options.activate !== false || !config.activeProjectId) {
    config.activeProjectId = project.id;
  }
  writeHubConfig(config);
  return { config, project };
}

export function removeHubProject(projectId: string): HubConfig {
  const config = readHubConfig();
  config.projects = config.projects.filter((p) => p.id !== projectId);
  if (config.activeProjectId === projectId) {
    config.activeProjectId = config.projects[0]?.id ?? null;
  }
  return writeHubConfig(config);
}

export function setActiveHubProject(projectId: string): { config: HubConfig; project: HubProjectEntry } {
  const config = readHubConfig();
  const found = config.projects.find((p) => p.id === projectId);
  if (!found) {
    throw new MangosteenError("not_found", `未在 Hub 中注册该项目: ${projectId}`);
  }
  found.lastOpenedAt = Date.now();
  config.activeProjectId = found.id;
  writeHubConfig(config);
  return { config, project: found };
}

export function setActiveGeneralWorkspace(): HubConfig {
  const config = readHubConfig();
  config.activeProjectId = GENERAL_WORKSPACE_ID;
  return writeHubConfig(config);
}

export function setActiveRemoteProject(scopedProjectId: string): HubConfig {
  if (!parseScopedProjectId(scopedProjectId).isRemote) {
    throw new MangosteenError("invalid_input", `无效的远端项目 ID: ${scopedProjectId}`);
  }
  const config = readHubConfig();
  config.activeProjectId = scopedProjectId;
  return writeHubConfig(config);
}

export function clearActiveProjectForNode(nodeId: string): HubConfig {
  const config = readHubConfig();
  if (config.activeProjectId && parseScopedProjectId(config.activeProjectId).nodeId === nodeId) {
    config.activeProjectId = config.projects[0]?.id ?? GENERAL_WORKSPACE_ID;
    return writeHubConfig(config);
  }
  return config;
}

export function updateHubProject(
  projectId: string,
  patch: { name?: string; root?: string; pinned?: boolean },
): { config: HubConfig; project: HubProjectEntry; previousRoot: string } {
  const config = readHubConfig();
  const target = config.projects.find((p) => p.id === projectId);
  if (!target) {
    throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
  }
  const previousRoot = target.root;

  if (patch.name !== undefined) {
    const cleanName = patch.name.trim();
    if (!isSafeText(cleanName, 200)) {
      throw new MangosteenError("invalid_input", "项目名称无效或过长", {
        messageKey: "projectManage.errInvalidName",
      });
    }
    target.name = cleanName;
  }

  if (patch.root !== undefined) {
    const nextRoot = canonicalRoot(patch.root.trim());
    if (isGeneralWorkspacePath(nextRoot)) {
      throw new MangosteenError("invalid_input", "不能将项目目录修改为内置通用会话目录");
    }
    if (config.projects.some((p) => p.id !== projectId && p.root === nextRoot)) {
      throw new MangosteenError("invalid_input", `该项目目录已在 Hub 中注册: ${nextRoot}`, {
        messageKey: "projectManage.errDuplicatePath",
        messageParams: { path: nextRoot },
      });
    }
    target.root = nextRoot;
  }

  if (patch.pinned !== undefined) {
    if (patch.pinned) target.pinned = true;
    else delete target.pinned;
  }

  writeHubConfig(config);
  return { config, project: target, previousRoot };
}

export function syncHubProjectNameByRoot(root: string, name: string): boolean {
  let base: string;
  try {
    base = canonicalRoot(root);
  } catch {
    return false;
  }
  const cleanName = name.trim();
  if (!isSafeText(cleanName, 200)) {
    return false;
  }
  const config = readHubConfig();
  const target = config.projects.find((p) => p.root === base);
  if (!target || target.name === cleanName) {
    return false;
  }
  target.name = cleanName;
  writeHubConfig(config);
  return true;
}

export function updateHubProjectMeta(
  projectId: string,
  patch: { pinned: boolean },
): HubConfig {
  const cfg = readHubConfig();
  const target = cfg.projects.find((p) => p.id === projectId);
  if (!target) {
    throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
  }
  if (patch.pinned) target.pinned = true;
  else delete target.pinned;
  writeHubConfig(cfg);
  return cfg;
}

export function updateHubPreferences(patch: {
  outputLanguage?: OutputLanguage;
  modelVisibility?: HubModelVisibilityConfig | null;
  notifications?: HubNotificationsConfig | null;
  terminal?: HubTerminalConfig | null;
}): HubConfig {
  const config = readHubConfig();
  if (patch.outputLanguage !== undefined) {
    const valid = normalizeOutputLanguage(patch.outputLanguage);
    if (!valid) {
      throw new MangosteenError("invalid_input", `不支持的输出语言配置: ${String(patch.outputLanguage)}`);
    }
    config.outputLanguage = valid;
  }
  if (patch.modelVisibility !== undefined) {
    const normalized = patch.modelVisibility === null ? undefined : normalizeModelVisibilityConfig(patch.modelVisibility);
    if (normalized) config.modelVisibility = normalized;
    else delete config.modelVisibility;
  }
  if (patch.notifications !== undefined) {
    const normalized = patch.notifications === null ? undefined : normalizeNotificationsConfig(patch.notifications);
    if (normalized) config.notifications = normalized;
    else delete config.notifications;
  }
  if (patch.terminal !== undefined) {
    const normalized = patch.terminal === null ? undefined : normalizeTerminalConfig(patch.terminal);
    if (normalized) config.terminal = normalized;
    else delete config.terminal;
  }
  return writeHubConfig(config);
}

const FEISHU_APP_ID_RE = /^cli_[A-Za-z0-9]{6,64}$/;
const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9]{6,64}$/;

export function isValidFeishuAppId(value: string): boolean {
  return FEISHU_APP_ID_RE.test(value);
}

export function isValidFeishuOpenId(value: string): boolean {
  return FEISHU_OPEN_ID_RE.test(value);
}

function normalizeFeishuConfig(raw: unknown): HubFeishuConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: HubFeishuConfig = {};
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  if (typeof obj.appId === "string" && isValidFeishuAppId(obj.appId.trim())) out.appId = obj.appId.trim();
  if (typeof obj.openId === "string" && isValidFeishuOpenId(obj.openId.trim())) out.openId = obj.openId.trim();
  if (typeof obj.defaultProjectId === "string") {
    const id = obj.defaultProjectId.trim();
    if (id.length > 0 && id.length <= 128) out.defaultProjectId = id;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Replaces the Feishu bot settings. Invalid ids are rejected rather than silently dropped. */
export function updateHubFeishuConfig(next: HubFeishuConfig): HubConfig {
  if (next.appId !== undefined && !isValidFeishuAppId(next.appId)) {
    throw new MangosteenError("invalid_input", "App ID 格式不正确，应以 cli_ 开头");
  }
  if (next.openId !== undefined && !isValidFeishuOpenId(next.openId)) {
    throw new MangosteenError("invalid_input", "open_id 格式不正确，应以 ou_ 开头");
  }
  const config = readHubConfig();
  const normalized = normalizeFeishuConfig(next);
  if (normalized) config.feishu = normalized;
  else delete config.feishu;
  return writeHubConfig(config);
}

function normalizeTerminalConfig(raw: unknown): HubTerminalConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.allowRemote === "boolean") {
    return { allowRemote: obj.allowRemote };
  }
  return undefined;
}

const SANDBOX_ENV_ALLOWLIST_ENTRY_RE = /^[A-Za-z_][A-Za-z0-9_]*\*?$/;

function normalizeSandboxConfig(raw: unknown): HubSandboxConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: HubSandboxConfig = {};
  if (Array.isArray(obj.extraEnvAllowlist)) {
    const clean = Array.from(
      new Set(
        obj.extraEnvAllowlist
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter((item) => item.length > 0 && item.length <= 128 && SANDBOX_ENV_ALLOWLIST_ENTRY_RE.test(item)),
      ),
    );
    if (clean.length > 0) out.extraEnvAllowlist = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeNotificationsConfig(raw: unknown): HubNotificationsConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: HubNotificationsConfig = {};
  if (typeof obj.webhookEnabled === "boolean") out.webhookEnabled = obj.webhookEnabled;
  if (typeof obj.webhookUrl === "string") {
    const url = obj.webhookUrl.trim();
    if (url.length > 0 && url.length <= 2048) out.webhookUrl = url;
  }
  if (typeof obj.publicBaseUrl === "string") {
    const base = obj.publicBaseUrl.trim().replace(/\/+$/, "");
    if (base.length > 0 && base.length <= 512) out.publicBaseUrl = base;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeObservabilityConfig(raw: unknown): HubObservabilityConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: HubObservabilityConfig = {};
  if (typeof obj.traceRetentionDays === "number" && Number.isFinite(obj.traceRetentionDays) && obj.traceRetentionDays >= 1) {
    out.traceRetentionDays = Math.min(3650, Math.floor(obj.traceRetentionDays));
  }
  if (obj.billingOverrides && typeof obj.billingOverrides === "object" && !Array.isArray(obj.billingOverrides)) {
    const cleanBilling: Record<string, RunBillingMode> = {};
    for (const [k, v] of Object.entries(obj.billingOverrides as Record<string, unknown>)) {
      const key = k.trim();
      if (!key) continue;
      if (v === "subscription" || v === "api" || v === "free") {
        cleanBilling[key] = v;
      }
    }
    if (Object.keys(cleanBilling).length > 0) out.billingOverrides = cleanBilling;
  }
  if (obj.pricingOverrides && typeof obj.pricingOverrides === "object" && !Array.isArray(obj.pricingOverrides)) {
    const cleanPricing: Record<string, ModelPriceOverride> = {};
    for (const [k, v] of Object.entries(obj.pricingOverrides as Record<string, unknown>)) {
      const key = k.trim();
      if (!key || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const pv = v as Record<string, unknown>;
      if (
        typeof pv.input === "number" &&
        Number.isFinite(pv.input) &&
        pv.input >= 0 &&
        typeof pv.output === "number" &&
        Number.isFinite(pv.output) &&
        pv.output >= 0
      ) {
        cleanPricing[key] = {
          input: pv.input,
          output: pv.output,
          ...(typeof pv.cacheRead === "number" && Number.isFinite(pv.cacheRead) && pv.cacheRead >= 0
            ? { cacheRead: pv.cacheRead }
            : {}),
          ...(typeof pv.cacheWrite === "number" && Number.isFinite(pv.cacheWrite) && pv.cacheWrite >= 0
            ? { cacheWrite: pv.cacheWrite }
            : {}),
          ...(typeof pv.contextWindow === "number" && Number.isFinite(pv.contextWindow) && pv.contextWindow > 0
            ? { contextWindow: Math.floor(pv.contextWindow) }
            : {}),
        };
      }
    }
    if (Object.keys(cleanPricing).length > 0) out.pricingOverrides = cleanPricing;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function writeDaemonInfo(info: DaemonInfo): string {
  ensureHubDir();
  const filePath = daemonInfoPath();
  atomicWriteJson(filePath, info);
  return filePath;
}

export function readDaemonInfo(): DaemonInfo | null {
  try {
    const filePath = daemonInfoPath();
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<DaemonInfo>;
    if (typeof raw.pid !== "number" || typeof raw.port !== "number" || typeof raw.url !== "string") {
      return null;
    }
    return raw as DaemonInfo;
  } catch {
    return null;
  }
}

export function removeDaemonInfo(expectedPid = process.pid): void {
  try {
    const current = readDaemonInfo();
    if (current && current.pid === expectedPid) {
      fs.rmSync(daemonInfoPath(), { force: true });
    }
  } catch {
    // Ignore cleanup failures.
  }
}

/** Returns true when a directory looks like a project repo and is not the default user home directory. */
export function isAutoRegistrableProjectRoot(root: string): boolean {
  const canonical = canonicalRoot(root);
  const homeCandidates = [process.env.HOME?.trim(), os.homedir()].filter((v): v is string => Boolean(v));
  for (const candidate of homeCandidates) {
    try {
      if (canonical === canonicalRoot(candidate)) return false;
    } catch {
      // Ignore unresolvable homedir in isolated environments.
    }
  }
  return fs.existsSync(path.join(canonical, ".git")) || fs.existsSync(path.join(canonical, MANGOSTEEN_DIR, "project.json"));
}

/** Lists immediate subdirectories safely for the local directory browser modal. */
export function browseDirectory(targetPath?: string): {
  currentPath: string;
  parentPath: string | null;
  isGitRepo: boolean;
  mangosteenInitialized: boolean;
  entries: BrowseEntry[];
} {
  const rawTarget = targetPath?.trim() || os.homedir();
  const currentPath = canonicalRoot(rawTarget);
  const parsedParent = path.dirname(currentPath);
  const parentPath = parsedParent && parsedParent !== currentPath ? parsedParent : null;

  const isGit = (dir: string) => fs.existsSync(path.join(dir, ".git"));
  const isMgs = (dir: string) => fs.existsSync(path.join(dir, MANGOSTEEN_DIR, "project.json"));

  const dirents = fs.readdirSync(currentPath, { withFileTypes: true });
  const entries: BrowseEntry[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink() || !d.isDirectory()) continue;
    if (d.name.startsWith(".")) continue;
    const full = path.join(currentPath, d.name);
    try {
      entries.push({
        name: d.name,
        path: full,
        isDirectory: true,
        isGitRepo: isGit(full),
        mangosteenInitialized: isMgs(full),
      });
    } catch {
      // Skip unreadable directories.
    }
  }

  entries.sort((a, b) => Number(b.isGitRepo) - Number(a.isGitRepo) || a.name.localeCompare(b.name));
  return {
    currentPath,
    parentPath,
    isGitRepo: isGit(currentPath),
    mangosteenInitialized: isMgs(currentPath),
    entries: entries.slice(0, 200),
  };
}
