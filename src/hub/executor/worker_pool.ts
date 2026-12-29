import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteJson, isProcessAlive, readJsonStrict } from "../../core/fs.ts";
import { resolveCommandSpawn } from "../../core/shell.ts";
import type { HarnessId, RunWorkerMode } from "../../core/types.ts";
import { createCodexClientConnection, type CodexClientConnection } from "../codex_app_server.ts";
import { ACP_PROFILES, type AcpHarnessProfile } from "../drivers/acp_profiles.ts";
import { createAcpClientConnection, type AcpClientConnection } from "../drivers/acp_driver.ts";
import { resolveHubDir } from "../registry.ts";
import {
  canonicalOrSelf,
  isProcessGroupAlive,
  readProcessIdentity,
  terminateOrphanedProcessGroup,
} from "./types.ts";

export const DEFAULT_WARM_WORKER_HARNESSES: ReadonlySet<HarnessId> = new Set<HarnessId>(["agy", "codex", "acp"]);
export const DEFAULT_MAX_IDLE_PER_HARNESS: Readonly<Partial<Record<HarnessId, number>>> = {
  agy: 2,
  codex: 2,
  acp: 2,
};
export const DEFAULT_MAX_IDLE_GLOBAL = 6;
export const DEFAULT_IDLE_TTL_MS = 20 * 60_000;
export const DEFAULT_MAX_TURNS_PER_WORKER = 32;
export const DEFAULT_MAX_WORKER_AGE_MS = 60 * 60_000;

export type WarmWorkerScope = "lead" | "readonly";
export type WarmWorkerProtocol = "acp" | "codex";

export interface WarmWorkerConnection {
  isReusable(): boolean;
  markTainted(): void;
  disposeAsync(graceMs?: number, onSettled?: () => void): void;
}

export interface WorkerLeaseKeyComponents {
  harness: HarnessId;
  /** Per-runtime process identity (e.g. `codex`, `agy`, `acp::<agentId>`). Defaults to `harness`. */
  runtimeIdentity?: string;
  scope?: WarmWorkerScope;
  root: string;
  taskId: string;
  codeRoot: string;
  command: string;
  args: readonly string[];
  envSignature: string;
  mcpSignature?: string;
  reuseKey?: string;
}

export interface AcquireWorkerBaseRequest {
  harness: HarnessId;
  /** Per-runtime process identity (e.g. `codex`, `agy`, `acp::<agentId>`). Defaults to `harness`. */
  runtimeIdentity?: string;
  scope?: WarmWorkerScope;
  root: string;
  taskId: string;
  codeRoot: string;
  command: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  mcpSignature?: string;
  reuseKey?: string;
}

export interface AcquireAcpWorkerRequest extends AcquireWorkerBaseRequest {
  protocol?: "acp";
  profile: AcpHarnessProfile;
  /** Optional prior write-mode reuseKey eligible for a one-shot live Auto -> Plan switch. */
  transitionFromReuseKey?: string;
}

export interface AcquireCodexWorkerRequest extends AcquireWorkerBaseRequest {
  protocol: "codex";
  profile?: undefined;
}

export type AcquireWorkerRequest = AcquireAcpWorkerRequest | AcquireCodexWorkerRequest;

interface WarmWorkerEntryBase {
  readonly id: string;
  leaseKey: string;
  reuseKey?: string;
  readonly runtimeIdentity: string;
  readonly scope: WarmWorkerScope;
  readonly root: string;
  readonly taskId: string;
  readonly harness: HarnessId;
  readonly codeRoot: string;
  readonly child: ChildProcess;
  readonly workerIdentity?: string;
  state: "leased" | "idle" | "disposed";
  readonly createdAt: number;
  lastUsedAt: number;
  turnsServed: number;
  evictAfterTurn: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface AcpWarmWorkerEntry extends WarmWorkerEntryBase {
  readonly protocol: "acp";
  readonly connection: AcpClientConnection;
}

export interface CodexWarmWorkerEntry extends WarmWorkerEntryBase {
  readonly protocol: "codex";
  readonly connection: CodexClientConnection;
}

export type WarmWorkerEntry = AcpWarmWorkerEntry | CodexWarmWorkerEntry;

export interface AcquireAcpWorkerResult {
  worker: AcpWarmWorkerEntry;
  workerMode: Exclude<RunWorkerMode, "ephemeral">;
}

export interface AcquireCodexWorkerResult {
  worker: CodexWarmWorkerEntry;
  workerMode: Exclude<RunWorkerMode, "ephemeral">;
}

export type AcquireWorkerResult = AcquireAcpWorkerResult | AcquireCodexWorkerResult;

export interface ProtocolWorkerPoolOptions {
  enabledHarnesses?: ReadonlySet<HarnessId>;
  maxIdlePerHarness?: Partial<Record<HarnessId, number>>;
  maxIdleGlobal?: number;
  idleTtlMs?: number;
  maxTurnsPerWorker?: number;
  maxWorkerAgeMs?: number;
  /** Path to warm-workers.json registry; set `null` to disable disk persistence (e.g. unit tests). */
  registryFilePath?: string | null;
}

export interface WorkerPoolStats {
  total: number;
  leased: number;
  idle: number;
  byHarness: Record<string, { leased: number; idle: number }>;
}

interface PersistedWarmWorkerRecord {
  workerId: string;
  workerPid: number;
  workerIdentity?: string;
  hubPid: number;
  root: string;
  taskId: string;
  harness: HarnessId;
  createdAt: number;
}

interface PersistedWarmWorkerRegistry {
  schemaVersion: 1;
  entries: PersistedWarmWorkerRecord[];
}

const EXCLUDED_ENV_KEYS = new Set<string>(["MANGOSTEEN_RUN_ID", "MANGOSTEEN_WORKER_ID"]);

export function resolveAcpProfileForHarness(harness: HarnessId): AcpHarnessProfile | undefined {
  return ACP_PROFILES.find((p) => p.harness === harness);
}

export function resolveEnabledWarmHarnessesFromEnv(
  raw = process.env.MANGOSTEEN_WARM_WORKER_HARNESSES,
): Set<HarnessId> {
  if (raw === undefined) {
    return new Set(DEFAULT_WARM_WORKER_HARNESSES);
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "none" || trimmed === "0" || trimmed === "false" || trimmed === "off") {
    return new Set();
  }
  const allowed = new Set<HarnessId>();
  for (const part of trimmed.split(",")) {
    const id = part.trim() as HarnessId;
    if (id === "agy" || id === "codex" || id === "acp") {
      allowed.add(id);
    }
  }
  return allowed;
}

export function resolveIdleTtlMsFromEnv(raw = process.env.MANGOSTEEN_WARM_WORKER_IDLE_TTL_MS): number {
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 100) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_IDLE_TTL_MS;
}

export function computeEnvSignature(env: Record<string, string | undefined>): string {
  const hash = createHash("sha256");
  const keys = Object.keys(env).sort();
  for (const key of keys) {
    if (EXCLUDED_ENV_KEYS.has(key)) continue;
    const val = env[key];
    if (val === undefined) continue;
    hash.update(key);
    hash.update("=");
    hash.update(val);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function computeWorkerLeaseKey(components: WorkerLeaseKeyComponents): string {
  const normalized = {
    harness: components.harness,
    runtimeIdentity: components.runtimeIdentity ?? components.harness,
    scope: components.scope ?? "lead",
    root: canonicalOrSelf(components.root),
    taskId: components.taskId,
    codeRoot: canonicalOrSelf(components.codeRoot),
    command: components.command,
    args: [...components.args],
    envSignature: components.envSignature,
    mcpSignature: components.mcpSignature ?? "",
    reuseKey: components.reuseKey,
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/**
 * Bounded, task-isolated, sandbox-checked warm ACP worker pool.
 *
 * Security & correctness invariants:
 * 1. Zero privilege escalation: LeaseKey binds harness, root, taskId, codeRoot,
 *    sandboxSignature, command, args, and envSignature (excluding per-run IDs).
 * 2. Single-slot-per-task replacement: acquiring a new lease for (root, taskId, harness)
 *    evicts any older idle worker for the same task+harness (e.g. Plan <-> Auto switch).
 * 3. Taint-on-error: any non-healthy release, cancellation, or transport error immediately
 *    destroys the process group (-pgid) instead of returning to idle.
 * 4. Bounded resources: strict per-harness + global idle LRU caps, idle TTL, and age/turn rotation.
 * 5. Crash orphan recovery: warm-workers.json tracks active warm PIDs by hubPid.
 */
export class ProtocolWorkerPool {
  private readonly workers = new Map<string, WarmWorkerEntry>();
  private readonly disposingWorkers = new Map<
    string,
    { record: PersistedWarmWorkerRecord; connection: WarmWorkerConnection }
  >();
  private readonly disposedWaiters = new Set<() => void>();
  private readonly stderrDrains = new Map<string, () => void>();
  private readonly enabledHarnesses: ReadonlySet<HarnessId>;
  private readonly maxIdlePerHarness: Partial<Record<HarnessId, number>>;
  private readonly maxIdleGlobal: number;
  private readonly idleTtlMs: number;
  private readonly maxTurnsPerWorker: number;
  private readonly maxWorkerAgeMs: number;
  private readonly registryFilePath: string | null;

  constructor(options: ProtocolWorkerPoolOptions = {}) {
    this.enabledHarnesses = options.enabledHarnesses ?? resolveEnabledWarmHarnessesFromEnv();
    this.maxIdlePerHarness = { ...DEFAULT_MAX_IDLE_PER_HARNESS, ...(options.maxIdlePerHarness ?? {}) };
    this.maxIdleGlobal = Math.max(0, options.maxIdleGlobal ?? DEFAULT_MAX_IDLE_GLOBAL);
    this.idleTtlMs = Math.max(100, options.idleTtlMs ?? resolveIdleTtlMsFromEnv());
    this.maxTurnsPerWorker = Math.max(1, options.maxTurnsPerWorker ?? DEFAULT_MAX_TURNS_PER_WORKER);
    this.maxWorkerAgeMs = Math.max(1_000, options.maxWorkerAgeMs ?? DEFAULT_MAX_WORKER_AGE_MS);
    this.registryFilePath =
      options.registryFilePath === undefined
        ? path.join(resolveHubDir(), "warm-workers.json")
        : options.registryFilePath;
  }

  isHarnessEnabled(harness: HarnessId): boolean {
    return this.enabledHarnesses.has(harness);
  }

  acquire(req: AcquireCodexWorkerRequest): AcquireCodexWorkerResult;
  acquire(req: AcquireAcpWorkerRequest): AcquireAcpWorkerResult;
  acquire(req: AcquireWorkerRequest): AcquireWorkerResult;
  acquire(req: AcquireWorkerRequest): AcquireWorkerResult {
    const baseRoot = canonicalOrSelf(req.root);
    const codeRoot = canonicalOrSelf(req.codeRoot);
    const scope: WarmWorkerScope = req.scope ?? "lead";
    const runtimeIdentity = req.runtimeIdentity ?? req.harness;
    const protocol: WarmWorkerProtocol = req.protocol === "codex" ? "codex" : "acp";
    const envSignature = computeEnvSignature(req.env);
    const leaseKey = computeWorkerLeaseKey({
      harness: req.harness,
      runtimeIdentity,
      scope,
      root: baseRoot,
      taskId: req.taskId,
      codeRoot,
      command: req.command,
      args: req.args,
      envSignature,
      mcpSignature: req.mcpSignature,
      reuseKey: req.reuseKey,
    });

    const now = Date.now();
    // 1. Check for a healthy idle worker with exact matching leaseKey.
    for (const entry of Array.from(this.workers.values())) {
      if (entry.leaseKey !== leaseKey || entry.state !== "idle" || entry.protocol !== protocol) continue;
      const withinLimits =
        !entry.evictAfterTurn &&
        entry.turnsServed < this.maxTurnsPerWorker &&
        now - entry.createdAt < this.maxWorkerAgeMs &&
        entry.connection.isReusable() &&
        fs.existsSync(codeRoot);
      if (withinLimits) {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        entry.state = "leased";
        entry.lastUsedAt = now;
        entry.turnsServed += 1;
        return entry.protocol === "codex"
          ? { worker: entry, workerMode: "warm_reuse" }
          : { worker: entry, workerMode: "warm_reuse" };
      }
      this.disposeWorker(entry, 100);
    }

    // 1b. Explicit one-shot live ACP Auto -> Plan transition: reuse a verified idle write worker
    //     that advertises `plan` mode, and immediately re-key it to the distinct plan lease/reuseKey
    //     so write and plan persisted/warm boundaries never alias.
    if (protocol === "acp" && req.protocol !== "codex" && req.transitionFromReuseKey) {
      const fromLeaseKey = computeWorkerLeaseKey({
        harness: req.harness,
        runtimeIdentity,
        scope,
        root: baseRoot,
        taskId: req.taskId,
        codeRoot,
        command: req.command,
        args: req.args,
        envSignature,
        mcpSignature: req.mcpSignature,
        reuseKey: req.transitionFromReuseKey,
      });
      for (const entry of Array.from(this.workers.values())) {
        if (entry.protocol !== "acp" || entry.leaseKey !== fromLeaseKey || entry.state !== "idle") continue;
        const withinLimits =
          !entry.evictAfterTurn &&
          entry.turnsServed < this.maxTurnsPerWorker &&
          now - entry.createdAt < this.maxWorkerAgeMs &&
          entry.connection.isReusable() &&
          entry.connection.supportsPlanSwitch &&
          fs.existsSync(codeRoot);
        if (withinLimits) {
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
          entry.leaseKey = leaseKey;
          entry.reuseKey = req.reuseKey;
          entry.state = "leased";
          entry.lastUsedAt = now;
          entry.turnsServed += 1;
          return { worker: entry, workerMode: "warm_reuse" };
        }
      }
    }

    // 2. Single-slot-per-(task, runtimeIdentity, scope) replacement: evict any older idle worker in
    //    the SAME runtime & scope without letting Custom ACP Agent A evict Custom ACP Agent B.
    for (const entry of Array.from(this.workers.values())) {
      if (
        entry.root !== baseRoot ||
        entry.taskId !== req.taskId ||
        entry.runtimeIdentity !== runtimeIdentity ||
        entry.scope !== scope
      ) {
        continue;
      }
      if (entry.state === "idle") {
        this.disposeWorker(entry, 100);
      } else if (entry.state === "leased") {
        entry.evictAfterTurn = true;
      }
    }

    // 3. Cold spawn detached child process with stable worker environment (no MANGOSTEEN_RUN_ID).
    const workerId = `wrk-${randomBytes(6).toString("hex")}`;
    const spawnEnv: Record<string, string | undefined> = { ...req.env };
    delete spawnEnv.MANGOSTEEN_RUN_ID;
    spawnEnv.MANGOSTEEN_WORKER_ID = workerId;

    const resolvedSpawn = resolveCommandSpawn(req.command, req.args);
    const child = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: codeRoot,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv,
    });
    const workerIdentity = typeof child.pid === "number" && child.pid > 0 ? (readProcessIdentity(child.pid) ?? undefined) : undefined;

    // Keep stderr flowing while idle so kernel pipe buffers can never stall a warm worker.
    const stderrNoop = () => {};
    child.stderr?.on("data", stderrNoop);
    this.stderrDrains.set(workerId, () => {
      child.stderr?.off("data", stderrNoop);
    });

    const entry: WarmWorkerEntry =
      req.protocol === "codex"
        ? {
            id: workerId,
            leaseKey,
            reuseKey: req.reuseKey,
            runtimeIdentity,
            protocol: "codex",
            scope,
            root: baseRoot,
            taskId: req.taskId,
            harness: req.harness,
            codeRoot,
            child,
            ...(workerIdentity ? { workerIdentity } : {}),
            connection: createCodexClientConnection(child),
            state: "leased",
            createdAt: now,
            lastUsedAt: now,
            turnsServed: 1,
            evictAfterTurn: false,
            idleTimer: null,
          }
        : {
            id: workerId,
            leaseKey,
            reuseKey: req.reuseKey,
            runtimeIdentity,
            protocol: "acp",
            scope,
            root: baseRoot,
            taskId: req.taskId,
            harness: req.harness,
            codeRoot,
            child,
            ...(workerIdentity ? { workerIdentity } : {}),
            connection: createAcpClientConnection(child, req.profile),
            state: "leased",
            createdAt: now,
            lastUsedAt: now,
            turnsServed: 1,
            evictAfterTurn: false,
            idleTimer: null,
          };
    this.workers.set(workerId, entry);

    const onUnexpectedExit = () => {
      if (entry.state === "disposed") return;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 0);
      } else {
        entry.evictAfterTurn = true;
        this.persistRegistrySafe();
      }
    };
    child.once("exit", onUnexpectedExit);
    child.once("error", onUnexpectedExit);

    this.persistRegistrySafe();
    return entry.protocol === "codex"
      ? { worker: entry, workerMode: "cold_spawn" }
      : { worker: entry, workerMode: "cold_spawn" };
  }

  release(workerId: string, opts: { healthy: boolean; reason?: string }): void {
    const entry = this.workers.get(workerId);
    if (!entry || entry.state === "disposed") return;

    const now = Date.now();
    const shouldDispose =
      !opts.healthy ||
      entry.evictAfterTurn ||
      !entry.connection.isReusable() ||
      entry.turnsServed >= this.maxTurnsPerWorker ||
      now - entry.createdAt >= this.maxWorkerAgeMs ||
      this.maxIdleGlobal <= 0 ||
      this.getMaxIdleForHarness(entry.harness) <= 0;

    if (shouldDispose) {
      this.disposeWorker(entry, opts.healthy ? 150 : 0);
      return;
    }

    entry.state = "idle";
    entry.lastUsedAt = now;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 150);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref();

    this.enforceIdleCaps(entry.harness, entry.runtimeIdentity);
  }

  evictRuntime(runtimeIdentity: string, _reason?: string): number {
    let affected = 0;
    for (const entry of Array.from(this.workers.values())) {
      if (entry.runtimeIdentity !== runtimeIdentity) continue;
      affected += 1;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 100);
      } else if (entry.state === "leased") {
        entry.evictAfterTurn = true;
        entry.connection.markTainted();
      }
    }
    return affected;
  }

  canSwitchToPlan(reuseKey: string): boolean {
    return [...this.workers.values()].some(w => w.protocol === "acp" && w.state === "idle" &&
      w.reuseKey === reuseKey && !w.evictAfterTurn && w.connection.isReusable() && w.connection.supportsPlanSwitch &&
      w.turnsServed < this.maxTurnsPerWorker && Date.now() - w.createdAt < this.maxWorkerAgeMs);
  }

  /**
   * Leases an existing healthy idle lead Codex warm worker for a task so native
   * `thread/compact/start` can run in-place without cold-spawning a second app-server.
   */
  leaseIdleCodexWorker(root: string, taskId: string, reuseKey: string, threadId: string): CodexWarmWorkerEntry | null {
    const baseRoot = canonicalOrSelf(root);
    const now = Date.now();
    for (const entry of Array.from(this.workers.values())) {
      if (
        entry.protocol !== "codex" ||
        entry.scope !== "lead" ||
        entry.reuseKey !== reuseKey || entry.connection.activeThreadId !== threadId ||
        entry.root !== baseRoot ||
        entry.taskId !== taskId ||
        entry.state !== "idle"
      ) {
        continue;
      }
      if (
        entry.evictAfterTurn ||
        entry.turnsServed >= this.maxTurnsPerWorker ||
        now - entry.createdAt >= this.maxWorkerAgeMs ||
        !entry.connection.isReusable()
      ) {
        this.disposeWorker(entry, 100);
        continue;
      }
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.state = "leased";
      entry.lastUsedAt = now;
      return entry;
    }
    return null;
  }

  evictTask(root: string, taskId: string, _reason?: string): number {
    const baseRoot = canonicalOrSelf(root);
    let affected = 0;
    for (const entry of Array.from(this.workers.values())) {
      if (entry.root !== baseRoot || entry.taskId !== taskId) continue;
      affected += 1;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 100);
      } else if (entry.state === "leased") {
        entry.evictAfterTurn = true;
        entry.connection.markTainted();
      }
    }
    return affected;
  }

  evictProject(root: string, _reason?: string): number {
    const baseRoot = canonicalOrSelf(root);
    let affected = 0;
    for (const entry of Array.from(this.workers.values())) {
      if (entry.root !== baseRoot) continue;
      affected += 1;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 100);
      } else if (entry.state === "leased") {
        entry.evictAfterTurn = true;
        entry.connection.markTainted();
      }
    }
    return affected;
  }

  evictAll(_reason?: string): number {
    let affected = 0;
    for (const entry of Array.from(this.workers.values())) {
      affected += 1;
      if (entry.state === "idle") {
        this.disposeWorker(entry, 100);
      } else if (entry.state === "leased") {
        entry.evictAfterTurn = true;
        entry.connection.markTainted();
      }
    }
    return affected;
  }

  shutdownAll(): void {
    for (const entry of Array.from(this.workers.values())) {
      this.disposeWorker(entry, 0);
    }
    this.workers.clear();
    // 同步升级所有已在清理窗口期内的 worker，立即向其进程组发送 SIGTERM。
    for (const item of Array.from(this.disposingWorkers.values())) {
      item.connection.disposeAsync(0);
    }
    this.persistRegistrySafe();
  }

  /**
   * Waits for all disposing warm worker process groups to settle (up to `timeoutMs`).
   * Used during graceful Hub/Node shutdown so SIGTERM/SIGKILL and registry cleanup finish cleanly.
   */
  waitForDisposed(timeoutMs = 1500): Promise<void> {
    if (this.disposingWorkers.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.disposedWaiters.delete(finish);
        resolve();
      };
      this.disposedWaiters.add(finish);
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      timer.unref?.();
    });
  }

  /**
   * Cleans up warm worker process groups left behind if a previous Hub process died via SIGKILL.
   */
  recoverOrphanedWorkers(): number {
    if (!this.registryFilePath || !fs.existsSync(this.registryFilePath)) return 0;
    let registry: PersistedWarmWorkerRegistry | null = null;
    try {
      registry = readJsonStrict<PersistedWarmWorkerRegistry>(this.registryFilePath, 512 * 1024);
    } catch {
      return 0;
    }
    const entries = Array.isArray(registry?.entries) ? registry.entries : [];
    const surviving: PersistedWarmWorkerRecord[] = [];
    let recovered = 0;

    for (const rec of entries) {
      if (!rec || typeof rec.workerPid !== "number" || typeof rec.hubPid !== "number") continue;
      if (rec.hubPid === process.pid) {
        if (this.workers.has(rec.workerId) || this.disposingWorkers.has(rec.workerId)) surviving.push(rec);
        continue;
      }
      if (isProcessAlive(rec.hubPid)) {
        surviving.push(rec);
        continue;
      }
      if (isProcessAlive(rec.workerPid) || isProcessGroupAlive(rec.workerPid)) {
        if (
          terminateOrphanedProcessGroup(rec.workerPid, {
            ...(rec.workerIdentity ? { identity: rec.workerIdentity } : {}),
            envMarker: { key: "MANGOSTEEN_WORKER_ID", value: rec.workerId },
          })
        ) {
          recovered += 1;
        }
      }
    }

    try {
      if (surviving.length === 0) {
        fs.rmSync(this.registryFilePath, { force: true });
      } else {
        atomicWriteJson(this.registryFilePath, {
          schemaVersion: 1,
          entries: surviving,
        } satisfies PersistedWarmWorkerRegistry);
      }
    } catch {
      // Best-effort registry cleanup.
    }
    return recovered;
  }

  snapshotStats(): WorkerPoolStats {
    let leased = 0;
    let idle = 0;
    const byHarness: Record<string, { leased: number; idle: number }> = {};
    for (const entry of this.workers.values()) {
      if (entry.state === "disposed") continue;
      const bucket = byHarness[entry.harness] ?? { leased: 0, idle: 0 };
      if (entry.state === "leased") {
        leased += 1;
        bucket.leased += 1;
      } else {
        idle += 1;
        bucket.idle += 1;
      }
      byHarness[entry.harness] = bucket;
    }
    return { total: leased + idle, leased, idle, byHarness };
  }

  private getMaxIdleForHarness(harness: HarnessId): number {
    const val = this.maxIdlePerHarness[harness];
    return typeof val === "number" ? Math.max(0, val) : 2;
  }

  private enforceIdleCaps(harness: HarnessId, runtimeIdentity: string): void {
    const runtimeLimit = this.getMaxIdleForHarness(harness);
    const sameRuntimeIdle = Array.from(this.workers.values())
      .filter((e) => e.state === "idle" && e.runtimeIdentity === runtimeIdentity)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (sameRuntimeIdle.length > runtimeLimit) {
      const oldest = sameRuntimeIdle.shift();
      if (oldest) this.disposeWorker(oldest, 150);
    }

    const allIdle = Array.from(this.workers.values())
      .filter((e) => e.state === "idle")
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (allIdle.length > this.maxIdleGlobal) {
      const oldest = allIdle.shift();
      if (oldest) this.disposeWorker(oldest, 150);
    }
  }

  private notifyDisposedWaitersIfEmpty(): void {
    if (this.disposingWorkers.size > 0) return;
    for (const waiter of Array.from(this.disposedWaiters)) {
      this.disposedWaiters.delete(waiter);
      waiter();
    }
  }

  private disposeWorker(entry: WarmWorkerEntry, graceMs: number): void {
    if (entry.state === "disposed") return;
    entry.state = "disposed";
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this.workers.delete(entry.id);
    const detachDrain = this.stderrDrains.get(entry.id);
    if (detachDrain) {
      detachDrain();
      this.stderrDrains.delete(entry.id);
    }
    const pid = entry.child.pid;
    if (typeof pid === "number" && pid > 0) {
      this.disposingWorkers.set(entry.id, {
        record: {
          workerId: entry.id,
          workerPid: pid,
          ...(entry.workerIdentity ? { workerIdentity: entry.workerIdentity } : {}),
          hubPid: process.pid,
          root: entry.root,
          taskId: entry.taskId,
          harness: entry.harness,
          createdAt: entry.createdAt,
        },
        connection: entry.connection,
      });
    }
    // 确认整个进程组彻底清理后再从登记表移除，避免 Hub 提前退出导致孤儿进程无法恢复。
    entry.connection.disposeAsync(graceMs, () => {
      if (this.disposingWorkers.delete(entry.id)) {
        this.persistRegistrySafe();
        this.notifyDisposedWaitersIfEmpty();
      }
    });
    this.persistRegistrySafe();
  }

  private persistRegistrySafe(): void {
    if (!this.registryFilePath) return;
    try {
      const existingEntries: PersistedWarmWorkerRecord[] = [];
      if (fs.existsSync(this.registryFilePath)) {
        try {
          const prev = readJsonStrict<PersistedWarmWorkerRegistry>(this.registryFilePath, 512 * 1024);
          if (Array.isArray(prev?.entries)) {
            for (const item of prev.entries) {
              if (item && item.hubPid !== process.pid && isProcessAlive(item.hubPid)) {
                existingEntries.push(item);
              }
            }
          }
        } catch {
          // Ignore corrupt registry and overwrite cleanly.
        }
      }

      const seenIds = new Set<string>();
      for (const entry of this.workers.values()) {
        if (entry.state === "disposed") continue;
        const pid = entry.child.pid;
        if (typeof pid !== "number" || pid <= 0) continue;
        seenIds.add(entry.id);
        existingEntries.push({
          workerId: entry.id,
          workerPid: pid,
          ...(entry.workerIdentity ? { workerIdentity: entry.workerIdentity } : {}),
          hubPid: process.pid,
          root: entry.root,
          taskId: entry.taskId,
          harness: entry.harness,
          createdAt: entry.createdAt,
        });
      }

      for (const { record } of this.disposingWorkers.values()) {
        if (seenIds.has(record.workerId)) continue;
        seenIds.add(record.workerId);
        existingEntries.push(record);
      }

      if (existingEntries.length === 0) {
        fs.rmSync(this.registryFilePath, { force: true });
      } else {
        atomicWriteJson(this.registryFilePath, {
          schemaVersion: 1,
          entries: existingEntries,
        } satisfies PersistedWarmWorkerRegistry);
      }
    } catch {
      // Registry persistence must never break run execution.
    }
  }
}
