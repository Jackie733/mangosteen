import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteJson, readJsonStrict, withNamedAdvisoryLock } from "../core/fs.ts";
import { resolveCommandSpawn } from "../core/shell.ts";
import { resolveHubDir } from "./registry.ts";
import {
  acpConfigPath,
  formatCustomAcpModelId,
  tryReadAcpConfigStatus,
} from "./acp_config.ts";
import { HARNESS_IDS, type DiscoveredModel, type HarnessId, type HarnessInfo } from "./types.ts";
import { builtinSlashCommandsForHarness } from "./harness_slash_commands.ts";
import {
  classifyTier,
  createCapabilityIndex,
  enrichCodexIndex,
  mergeModels,
  normalizeAgyModels,
  resolveCustomAcpModelEffort,
  type CapabilityIndex,
} from "./discovery/capabilities.ts";
import {
  AGY_DEFAULT_MODELS,
  detectAgyBillingMode,
  detectCodexBillingMode,
  getLocalCatalogFingerprint,
  parseAgyCliOutput,
  parseCodexModels,
} from "./discovery/catalog.ts";

export { classifyTier, type ModelCapabilityMeta } from "./discovery/capabilities.ts";
export { getLocalCatalogFingerprint } from "./discovery/catalog.ts";

export interface ProbeDependencies {
  homeDir?: string;
  hubDir?: string | null;
  which?: (cmd: string) => string | null;
  runCmd?: (cmd: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string }>;
  signal?: AbortSignal;
}

export function defaultWhichForPlatform(
  cmd: string,
  opts: {
    platform?: NodeJS.Platform;
    home?: string;
    env?: NodeJS.ProcessEnv;
    bunWhich?: (c: string) => string | null;
    statSync?: (p: string) => { isFile(): boolean };
    accessSync?: (p: string, mode: number) => void;
  } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const bunWhich = opts.bunWhich ?? ((c: string) => Bun.which(c) ?? null);
  const found = bunWhich(cmd);
  if (found) return found;

  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const statFn = opts.statSync ?? ((p: string) => fs.statSync(p));
  const accessFn = opts.accessSync ?? ((p: string, m: number) => fs.accessSync(p, m));

  if (platform === "win32") {
    const extNames = path.win32.extname(cmd) ? [cmd] : [`${cmd}.exe`, `${cmd}.cmd`, `${cmd}.bat`, cmd];
    const dirs = [
      env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Mangosteen", "bin") : "",
      path.win32.join(home, ".bun", "bin"),
      env.APPDATA ? path.win32.join(env.APPDATA, "npm") : "",
      path.win32.join(home, ".local", "bin"),
      path.win32.join(home, "scoop", "shims"),
      env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Programs", "Antigravity", "resources", "app", "bin") : "",
    ].filter(Boolean);
    for (const dir of dirs) {
      for (const name of extNames) {
        const candidate = path.win32.join(dir, name);
        try {
          if (statFn(candidate).isFile()) return candidate;
        } catch {
          // Try next location.
        }
      }
    }
    return null;
  }

  const extraDirs: string[] = [
    path.join(home, ".local/share/mise/shims"),
    path.join(home, ".local/bin"),
    path.join(home, ".bun/bin"),
    path.join(home, ".volta/bin"),
    path.join(home, ".vite-plus/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const versionParent of [
    path.join(home, ".vite-plus/js_runtime/node"),
    path.join(home, ".nvm/versions/node"),
  ]) {
    try {
      const entries = fs.readdirSync(versionParent).sort().reverse();
      for (const entry of entries) {
        extraDirs.push(path.join(versionParent, entry, "bin"));
      }
    } catch {
      // Ignore missing version-manager directories.
    }
  }
  const candidates = extraDirs.map((dir) => path.join(dir, cmd));
  for (const candidate of candidates) {
    try {
      if (!statFn(candidate).isFile()) continue;
      accessFn(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next executable location.
    }
  }
  return null;
}

function defaultWhich(cmd: string): string | null {
  return defaultWhichForPlatform(cmd);
}

function defaultRunCmd(
  cmd: string,
  args: string[],
  timeoutMs = 6000,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string }> {
  if (signal?.aborted) return Promise.resolve({ code: 1, stdout: "" });
  const home = os.homedir();
  const cmdDir = path.isAbsolute(cmd) ? path.dirname(cmd) : "";
  const extraDirs =
    process.platform === "win32"
      ? [
          cmdDir,
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Mangosteen", "bin") : "",
          path.join(home, ".bun", "bin"),
          process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
          path.join(home, ".local", "bin"),
        ].filter(Boolean)
      : [
          cmdDir,
          path.join(home, ".local/bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ].filter(Boolean);
  const existingPath = process.env.PATH ?? process.env.Path ?? "";
  const mergedPath = Array.from(new Set([...extraDirs, ...existingPath.split(path.delimiter).filter(Boolean)])).join(
    path.delimiter,
  );
  const resolved = resolveCommandSpawn(cmd, args);
  return new Promise((resolve) => {
    execFile(
      resolved.command,
      resolved.args,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PATH: mergedPath },
        ...(signal ? { signal } : {}),
      },
      (err, stdout) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code ?? 1)
            : err
              ? 1
              : 0;
        resolve({ code: exitCode, stdout: stdout ?? "" });
      },
    );
  });
}

export function harnessesSnapshotPath(hubDir?: string): string {
  return path.join(hubDir ?? resolveHubDir(), "harnesses-snapshot.json");
}

const PROBE_ARGS = {
  agy: ["models"],
};
type RemoteHarnessId = keyof typeof PROBE_ARGS;
type Executables = Record<HarnessId, string | null>;

const PENDING_NOTE = "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性";
const STALE_NOTE = "本次 CLI 枚举未成功，已保留上次探测快照";
const FAILED_NOTE = "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性";
const RETRY_COOLDOWN_MS = 30_000;

interface ProbeStamp {
  identity: string;
  retryAt?: number;
}

interface CachedProbe extends ProbeStamp {
  harness: HarnessInfo;
}

interface LocalCatalog {
  harnesses: HarnessInfo[];
  capIndex: CapabilityIndex;
}

type ProbeResult = Pick<HarnessInfo, "models" | "defaultModel">;

interface HarnessesSnapshotFile {
  schemaVersion: 1;
  savedAt: number;
  harnesses: HarnessInfo[];
  probes: Partial<Record<RemoteHarnessId, ProbeStamp>>;
}

function isRemoteHarness(id: string): id is RemoteHarnessId {
  return Object.hasOwn(PROBE_ARGS, id);
}

function readHarnessesSnapshot(filePath: string): Map<RemoteHarnessId, CachedProbe> {
  const entries = new Map<RemoteHarnessId, CachedProbe>();
  try {
    const raw = readJsonStrict<Partial<HarnessesSnapshotFile>>(filePath, 1024 * 1024);
    if (raw?.schemaVersion !== 1 || !Array.isArray(raw.harnesses)) return entries;
    for (const harness of raw.harnesses) {
      if (!harness || !isRemoteHarness(harness.id) || !harness.installed ||
          !Array.isArray(harness.models) || !Number.isFinite(harness.detectedAt)) continue;
      const stamp = raw.probes?.[harness.id];
      // Legacy snapshots cannot establish that the result belongs to this executable/account.
      if (typeof stamp?.identity !== "string") continue;
      const retryAt = typeof stamp.retryAt === "number" && Number.isFinite(stamp.retryAt) ? stamp.retryAt : undefined;
      if (retryAt === undefined && !hasDetectedModels(harness)) continue;
      entries.set(harness.id, { harness, identity: stamp.identity, retryAt });
    }
  } catch {
    // A missing, unreadable or malformed cache is a cold start.
  }
  return entries;
}

async function writeHarnessesSnapshot(
  filePath: string,
  id: RemoteHarnessId,
  entry: CachedProbe,
  isCurrent: () => boolean,
): Promise<CachedProbe | undefined> {
  try {
    return await withNamedAdvisoryLock(`${filePath}.lock`, () => {
      if (!isCurrent()) return;
      // Merge under the lock so an overlapping CLI refresh cannot wipe other providers' results.
      const entries = readHarnessesSnapshot(filePath);
      const previous = entries.get(id);
      if (entry.retryAt !== undefined && previous?.identity === entry.identity &&
          hasDetectedModels(previous.harness) &&
          (!hasDetectedModels(entry.harness) || previous.harness.detectedAt > entry.harness.detectedAt)) {
        entry = { ...entry, harness: markFailure(previous.harness) };
      }
      entries.set(id, entry);
      const harnesses: HarnessInfo[] = [];
      const probes: HarnessesSnapshotFile["probes"] = {};
      for (const [id, { harness, ...stamp }] of entries) {
        harnesses.push(harness);
        probes[id] = stamp;
      }
      atomicWriteJson(filePath, { schemaVersion: 1, savedAt: Date.now(), harnesses, probes } satisfies HarnessesSnapshotFile, 0o600);
      return entry;
    }, { waitTimeoutMs: 250 });
  } catch {
    // Keep the in-memory result if durable storage is unavailable.
    return isCurrent() ? entry : undefined;
  }
}

function hasDetectedModels(harness: HarnessInfo): boolean {
  return harness.models.some((model) => model?.source === "detected");
}

function markFailure(harness: HarnessInfo): HarnessInfo {
  const note = hasDetectedModels(harness) ? STALE_NOTE : FAILED_NOTE;
  return harness.note === note ? harness : { ...harness, note };
}

function resolveSnapshotHubDir(deps: Pick<ProbeDependencies, "hubDir" | "homeDir" | "which" | "runCmd">): string | null {
  if (deps.hubDir !== undefined) return deps.hubDir;
  if (deps.homeDir !== undefined || deps.which !== undefined || deps.runCmd !== undefined) return null;
  return resolveHubDir();
}

function resolveExecutables(which: NonNullable<ProbeDependencies["which"]>): Executables {
  return {
    codex: which("codex"),
    agy: which("agy"),
    acp: null,
  };
}

function buildCustomAcpHarness(
  hubDir: string | null,
  which: NonNullable<ProbeDependencies["which"]>,
  now: number,
  capIndex?: CapabilityIndex,
): HarnessInfo | null {
  const effectiveHubDir = hubDir ?? undefined;
  const status = tryReadAcpConfigStatus(effectiveHubDir);
  if (!status.ok) {
    return {
      id: "acp",
      label: "Custom ACP",
      subscription: "Custom ACP",
      installed: false,
      executable: null,
      models: [],
      defaultModel: null,
      detectedAt: now,
      note: status.error,
    };
  }
  const enabledAgents = status.config.agents.filter((a) => a.enabled !== false);
  if (enabledAgents.length === 0) return null;

  const models: DiscoveredModel[] = [];
  let firstExecutable: string | null = null;
  for (const agent of enabledAgents) {
    const resolvedCmd = path.isAbsolute(agent.command)
      ? fs.existsSync(agent.command)
        ? agent.command
        : null
      : which(agent.command);
    if (!resolvedCmd) continue;
    if (!firstExecutable) firstExecutable = resolvedCmd;
    const rawModels =
      agent.models && agent.models.length > 0
        ? agent.models
        : agent.defaultModel
          ? [agent.defaultModel]
          : ["default"];
    for (const m of rawModels) {
      const effortSpec = resolveCustomAcpModelEffort({
        bareModel: m,
        agentId: agent.id,
        modelOverride: agent.modelEfforts?.[m],
        agentDefaults: {
          ...(agent.supportedEfforts !== undefined ? { supportedEfforts: agent.supportedEfforts } : {}),
          ...(agent.defaultEffort ? { defaultEffort: agent.defaultEffort } : {}),
        },
        capIndex,
      });
      models.push({
        id: formatCustomAcpModelId(agent.id, m),
        label: m === "default" ? agent.name : `${agent.name} · ${m}`,
        provider: agent.id,
        tier: m === "default" ? "balanced" : classifyTier(m),
        source: "detected",
        supportedEfforts: effortSpec.supportedEfforts,
        ...(effortSpec.defaultEffort ? { defaultEffort: effortSpec.defaultEffort } : {}),
        ...(effortSpec.effortLocked ? { effortLocked: true } : {}),
      });
    }
  }
  return {
    id: "acp",
    label: "Custom ACP",
    subscription: "Custom ACP",
    installed: Boolean(firstExecutable && models.length > 0),
    executable: firstExecutable,
    models,
    defaultModel: models[0]?.id ?? null,
    detectedAt: now,
    ...(models.length === 0
      ? { note: "已配置自定义 ACP Agent，但未找到可执行命令，请检查 ~/.mangosteen-hub/acp.json" }
      : {}),
  };
}

function fileIdentity(file: string): string {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return "";
  }
}

function executionIdentity(id: RemoteHarnessId, executable: string, home: string): string {
  const env = process.env;
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const dataHome = env.XDG_DATA_HOME || path.join(home, ".local/share");
  const stateHome = env.XDG_STATE_HOME || path.join(home, ".local/state");
  let realPath: string;
  try {
    realPath = fs.realpathSync(executable);
  } catch {
    realPath = executable;
  }
  // AGY uses a different credential store for SSH sessions.
  const providerContext = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT);
  return createHash("sha256").update(JSON.stringify([
    id, executable, realPath, fileIdentity(realPath), process.geteuid?.(),
    home, configHome, dataHome, stateHome, providerContext,
  ])).digest("hex");
}

function readLocalHarnesses(
  homeDir: string,
  executables: Executables,
  hubDir: string | null,
  which: NonNullable<ProbeDependencies["which"]>,
): LocalCatalog {
  const codexParsed = parseCodexModels(homeDir);
  const capIndex = createCapabilityIndex();
  enrichCodexIndex(capIndex, codexParsed.models);
  const now = Date.now();

  const codexBillingMode = detectCodexBillingMode(homeDir);
  const agyBillingMode = detectAgyBillingMode(homeDir);
  const agyModels = mergeModels(normalizeAgyModels(AGY_DEFAULT_MODELS), "builtin", capIndex, "google-antigravity");
  const harnesses: HarnessInfo[] = [
    {
      id: "codex",
      label: "Codex CLI",
      subscription: codexBillingMode === "subscription" ? "ChatGPT Plus" : "OpenAI API",
      billingMode: codexBillingMode,
      installed: Boolean(executables.codex),
      executable: executables.codex,
      models: mergeModels(codexParsed.models, codexParsed.fromCache ? "detected" : "builtin", capIndex, "openai-codex"),
      defaultModel: codexParsed.defaultModel ?? codexParsed.models[0]?.id ?? null,
      detectedAt: now,
    },
    {
      id: "agy",
      label: "Antigravity (agy)",
      subscription: agyBillingMode === "subscription" ? "Google AI Pro / AGY" : "Gemini API",
      billingMode: agyBillingMode,
      installed: Boolean(executables.agy),
      executable: executables.agy,
      models: agyModels,
      defaultModel: agyDefaultModel(agyModels),
      detectedAt: now,
      note: PENDING_NOTE,
      slashCommands: builtinSlashCommandsForHarness("agy"),
    },
  ];
  const customAcp = buildCustomAcpHarness(hubDir, which, now, capIndex);
  if (customAcp) {
    harnesses.push(customAcp);
  }
  return { harnesses, capIndex };
}

function agyDefaultModel(models: HarnessInfo["models"]): string | null {
  return models.find((m) => m.id === "gemini-4-argon")?.id ??
    models.find((m) => m.id === "gemini-4-argon-medium")?.id ??
    models[0]?.id ?? null;
}

function parseProbeResult(_id: RemoteHarnessId, stdout: string, capIndex: CapabilityIndex): ProbeResult | null {
  const parsed = parseAgyCliOutput(stdout);
  if (!parsed.length) return null;
  const models = mergeModels(normalizeAgyModels(parsed), "detected", capIndex, "google-antigravity");
  return { models, defaultModel: agyDefaultModel(models) };
}

export interface HarnessProbe {
  id: RemoteHarnessId;
  identity: string;
  cached: CachedProbe | undefined;
  run(signal?: AbortSignal): Promise<HarnessInfo | undefined>;
}

/** Shared local and remote discovery for the foreground CLI and the hub catalog. */
export class HarnessDiscovery {
  private readonly which: NonNullable<ProbeDependencies["which"]>;
  private readonly hubDir: string | null;
  private readonly snapshotPath: string | null;
  private readonly cached: Map<RemoteHarnessId, CachedProbe>;
  private local?: LocalCatalog & { key: string };

  constructor(private readonly deps: ProbeDependencies = {}) {
    this.which = deps.which ?? defaultWhich;
    this.hubDir = resolveSnapshotHubDir(deps);
    this.snapshotPath = this.hubDir ? harnessesSnapshotPath(this.hubDir) : null;
    this.cached = this.snapshotPath ? readHarnessesSnapshot(this.snapshotPath) : new Map();
  }

  installedIds(): Set<HarnessId> {
    const ids = new Set<HarnessId>();
    for (const id of HARNESS_IDS) {
      if (id === "acp") {
        const custom = buildCustomAcpHarness(this.hubDir, this.which, Date.now());
        if (custom?.installed) ids.add("acp");
      } else if (this.which(id)) {
        ids.add(id);
      }
    }
    return ids;
  }

  getAcpEnrichmentContext(): { hubDir: string | null; capIndex?: CapabilityIndex } {
    return { hubDir: this.hubDir, capIndex: this.local?.capIndex };
  }

  observe(): { harnesses: HarnessInfo[]; probes: HarnessProbe[] } {
    const home = this.deps.homeDir ?? os.homedir();
    const executables = resolveExecutables(this.which);
    const acpIdentity = fileIdentity(acpConfigPath(this.hubDir ?? undefined));
    const key = JSON.stringify([home, executables, getLocalCatalogFingerprint(home), acpIdentity]);
    const { harnesses, capIndex } = this.local?.key === key
      ? this.local
      : (this.local = { ...readLocalHarnesses(home, executables, this.hubDir, this.which), key });
    const probes: HarnessProbe[] = [];
    const current = harnesses.map((fallback) => {
      const { id, executable } = fallback;
      if (!executable || !isRemoteHarness(id)) return fallback;
      const identity = executionIdentity(id, executable, home);
      const previous = this.cached.get(id);
      const cached = previous?.identity === identity ? previous : undefined;
      probes.push({
        id, identity, cached,
        run: (signal) => this.probe(id, executable, identity, fallback, capIndex, signal),
      });
      if (cached?.harness) {
        const refreshed: HarnessInfo = {
          ...cached.harness,
          subscription: fallback.subscription,
          billingMode: fallback.billingMode,
          ...(cached.harness.slashCommands || !fallback.slashCommands
            ? {}
            : { slashCommands: fallback.slashCommands }),
        };
        return refreshed;
      }
      return fallback;
    });
    return { harnesses: current, probes };
  }

  private async probe(
    id: RemoteHarnessId,
    executable: string,
    identity: string,
    fallback: HarnessInfo,
    capIndex: CapabilityIndex,
    signal?: AbortSignal,
  ): Promise<HarnessInfo | undefined> {
    const isCurrent = () => !signal?.aborted && this.which(id) === executable &&
      executionIdentity(id, executable, this.deps.homeDir ?? os.homedir()) === identity;
    if (!isCurrent()) return;
    const timeout = id === "agy" ? 8000 : 6000;
    let result: ProbeResult | null = null;
    try {
      const { code, stdout } = await (this.deps.runCmd
        ? this.deps.runCmd(executable, PROBE_ARGS[id], timeout)
        : defaultRunCmd(executable, PROBE_ARGS[id], timeout, signal));
      if (code === 0) result = parseProbeResult(id, stdout, capIndex);
    } catch {
      // A failed probe must not prevent another provider from publishing.
    }
    if (!isCurrent()) return;
    const now = Date.now();
    let entry: CachedProbe;
    if (result) {
      const { note: _note, ...local } = fallback;
      entry = { identity, harness: { ...local, ...result, detectedAt: now } };
    } else {
      const previous = this.cached.get(id);
      const base = previous?.identity === identity ? previous.harness : fallback;
      entry = { identity, harness: markFailure(base), retryAt: now + RETRY_COOLDOWN_MS };
    }
    const saved = this.snapshotPath ? await writeHarnessesSnapshot(this.snapshotPath, id, entry, isCurrent) : entry;
    if (!saved || signal?.aborted) return;
    this.cached.set(id, saved);
    return saved.harness;
  }
}

export function discoverHarnessesQuick(
  deps: Pick<ProbeDependencies, "homeDir" | "which" | "hubDir"> = {},
): HarnessInfo[] {
  return new HarnessDiscovery(deps).observe().harnesses;
}

export async function discoverHarnesses(deps: ProbeDependencies = {}): Promise<HarnessInfo[]> {
  const { harnesses, probes } = new HarnessDiscovery(deps).observe();
  await Promise.all(probes.map(async (probe) => {
    const harness = await probe.run(deps.signal);
    if (harness) harnesses[harnesses.findIndex((current) => current.id === harness.id)] = harness;
  }));
  return harnesses;
}
