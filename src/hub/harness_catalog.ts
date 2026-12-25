import { formatCustomAcpModelId, tryReadAcpConfigStatus, type CustomAcpAgentConfig } from "./acp_config.ts";
import { classifyTier, resolveCustomAcpModelEffort } from "./discovery/capabilities.ts";
import { HarnessDiscovery, type HarnessProbe, type ProbeDependencies } from "./discovery.ts";
import {
  areHarnessSlashCommandsEqual,
  builtinSlashCommandsForHarness,
  filterHarnessSlashCommands,
  normalizeSlashCommandName,
} from "./harness_slash_commands.ts";
import type { HarnessId, HarnessInfo, HarnessSlashCommand } from "./types.ts";

const CHECK_INTERVAL_MS = 15_000;
const REMOTE_CATALOG_TTL_MS = 30 * 60_000;

interface HarnessCatalogOptions {
  initialHarnesses?: HarnessInfo[];
  harnessProbe?: () => Promise<HarnessInfo[]>;
  discoveryDeps?: ProbeDependencies;
  isHarnessDisabled?: (id: HarnessId) => boolean;
  onChange: () => void;
}

interface ProbeFlight {
  identity: string;
  done: Promise<void>;
}

function needsRefresh(probe: HarnessProbe, now: number): boolean {
  const cached = probe.cached;
  if (!cached) return true;
  if (cached.retryAt !== undefined) return cached.retryAt <= now;
  // AGY enumeration can start a language server with high CPU/RSS. Reuse a valid
  // result until its execution identity changes or the user requests a refresh.
  return probe.id !== "agy" && cached.harness.detectedAt + REMOTE_CATALOG_TTL_MS <= now;
}

export class HarnessCatalog {
  private readonly discovery?: HarnessDiscovery;
  private items: HarnessInfo[];
  private readonly runtimeSlashCommands = new Map<string, HarnessSlashCommand[]>();
  private readonly discoveredCustomAcpModels = new Map<string, Array<{ id: string; label?: string }>>();
  private readonly nativeCompactSupport = new Map<string, boolean>();
  private controller = new AbortController();
  private readonly pending = new Map<HarnessId, ProbeFlight>();
  private manualRefresh?: Promise<HarnessInfo[]>;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;

  constructor(private readonly options: HarnessCatalogOptions) {
    if (options.initialHarnesses !== undefined || options.harnessProbe) {
      this.items = this.attachSlashCommands(options.initialHarnesses ?? []);
    } else {
      this.discovery = new HarnessDiscovery(options.discoveryDeps);
      this.items = this.attachSlashCommands(this.discovery.observe().harnesses);
    }
  }

  snapshot(): HarnessInfo[] {
    return this.items;
  }

  async installedIds(): Promise<Set<HarnessId>> {
    if (this.discovery) return this.discovery.installedIds();
    const items = this.options.harnessProbe ? await this.refresh() : this.items;
    return new Set(items.filter((harness) => harness.installed).map((harness) => harness.id));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    if (this.discovery) {
      this.timer = setInterval(() => { void this.update(false, this.controller.signal); }, CHECK_INTERVAL_MS);
      this.timer.unref();
      void this.update(false, this.controller.signal);
    } else if (this.options.harnessProbe) {
      // The legacy fixture has no per-provider interface. Keep its initial state on failure.
      void this.refresh().catch(() => {});
    }
  }

  refresh(): Promise<HarnessInfo[]> {
    const { signal } = this.controller;
    if (signal.aborted) return Promise.resolve(this.items);
    return this.manualRefresh ??= Promise.resolve().then(async () => {
      if (signal.aborted) return this.items;
      if (this.discovery) {
        await this.update(true, signal);
      } else if (this.options.harnessProbe) {
        const items = await this.options.harnessProbe();
        if (!signal.aborted) this.publish(items);
      }
      return this.items;
    }).finally(() => {
      if (!signal.aborted) this.manualRefresh = undefined;
    });
  }

  /** Trigger a non-forced refresh (e.g. after re-enabling a previously disabled CLI). */
  checkNow(): void {
    if (!this.started || !this.discovery || this.controller.signal.aborted) return;
    void this.update(false, this.controller.signal);
  }

  stop(): void {
    this.started = false;
    clearInterval(this.timer);
    this.timer = undefined;
    this.controller.abort();
    this.pending.clear();
    this.manualRefresh = undefined;
  }

  private async update(force: boolean, signal: AbortSignal): Promise<void> {
    const discovery = this.discovery;
    if (!discovery || signal.aborted) return;
    const { harnesses, probes } = discovery.observe();
    this.publish(harnesses);
    const now = Date.now();
    const pending: Promise<void>[] = [];
    for (const probe of probes) {
      if (!force && this.options.isHarnessDisabled?.(probe.id)) continue;
      if (force || needsRefresh(probe, now)) pending.push(this.runProbe(probe, signal));
    }
    await Promise.all(pending);
  }

  private runProbe(probe: HarnessProbe, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const flight = this.pending.get(probe.id);
    if (flight) {
      return flight.identity === probe.identity ? flight.done : flight.done.then(() => this.runProbe(probe, signal));
    }
    const done = Promise.resolve().then(async () => {
      const result = await probe.run(signal);
      if (result && !signal.aborted) {
        this.publish(this.items.map((harness) => harness.id === result.id ? result : harness));
      }
    }).finally(() => {
      if (this.pending.get(probe.id)?.done === done) this.pending.delete(probe.id);
    });
    this.pending.set(probe.id, { identity: probe.identity, done });
    return done;
  }

  /**
   * Updates live protocol-reported slash commands in memory and broadcasts on change.
   * Keyed by `runtimeIdentity` (`codex`, `agy`, `acp::<agentId>`) so multiple Custom ACP agents
   * never overwrite each other's advertised commands.
   */
  updateSlashCommands(
    harnessId: HarnessId,
    rawCommands: readonly Partial<HarnessSlashCommand>[],
    runtimeIdentity?: string,
  ): void {
    const runtimeKey = runtimeIdentity || harnessId;
    const advertisesCompact = rawCommands.some(
      (cmd) => cmd && typeof cmd.name === "string" && normalizeSlashCommandName(cmd.name)?.toLowerCase() === "compact",
    );
    this.nativeCompactSupport.set(runtimeKey, advertisesCompact);
    const filtered = filterHarnessSlashCommands(harnessId, rawCommands, "runtime");
    const prev = this.runtimeSlashCommands.get(runtimeKey);
    if (prev && areHarnessSlashCommandsEqual(prev, filtered)) return;
    this.runtimeSlashCommands.set(runtimeKey, filtered);

    // For multi-agent `"acp"`, aggregate deduplicated commands for UI catalog while keeping
    // exact per-runtime isolation via `getSlashCommandsForRuntime()`.
    const harnessView =
      harnessId === "acp"
        ? filterHarnessSlashCommands(
            "acp",
            Array.from(this.runtimeSlashCommands.entries())
              .filter(([key]) => key === "acp" || key.startsWith("acp::"))
              .flatMap(([, cmds]) => cmds),
            "runtime",
          )
        : filtered;

    let changed = false;
    const next = this.items.map((item) => {
      if (item.id !== harnessId) return item;
      if (areHarnessSlashCommandsEqual(item.slashCommands, harnessView)) return item;
      changed = true;
      return { ...item, slashCommands: harnessView };
    });
    if (changed) {
      this.items = next;
      this.options.onChange();
    }
  }

  /**
   * Merges live models reported by a Custom ACP agent during `session/new` (or `configOptions`)
   * into the `"acp"` harness catalog entry and remembers them across periodic catalog refreshes.
   */
  updateDiscoveredCustomAcpModels(
    agentId: string,
    discovered: ReadonlyArray<{ id: string; label?: string }>,
  ): void {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId || discovered.length === 0) return;
    const existingList = this.discoveredCustomAcpModels.get(cleanAgentId) ?? [];
    const byId = new Map<string, { id: string; label?: string }>(
      existingList.map((entry) => [entry.id, entry]),
    );
    let mapChanged = false;
    for (const m of discovered) {
      const bare = m.id.trim();
      if (!bare || bare.toLowerCase() === "default") continue;
      const label = m.label?.trim() || undefined;
      const prev = byId.get(bare);
      if (!prev || (label && prev.label !== label)) {
        byId.set(bare, label ? { id: bare, label } : { id: bare });
        mapChanged = true;
      }
    }
    if (!mapChanged) return;
    this.discoveredCustomAcpModels.set(cleanAgentId, Array.from(byId.values()));

    const next = this.attachDiscoveredCustomAcpModels(this.items);
    if (next.length === this.items.length && next.every((item, i) => item === this.items[i])) return;
    this.items = next;
    this.options.onChange();
  }

  getSlashCommandsForRuntime(runtimeIdentity: string, harnessId: HarnessId): HarnessSlashCommand[] | undefined {
    const exact = this.runtimeSlashCommands.get(runtimeIdentity);
    if (exact) return exact;
    if (runtimeIdentity !== harnessId) {
      return this.runtimeSlashCommands.get(harnessId);
    }
    return this.items.find((item) => item.id === harnessId)?.slashCommands;
  }

  supportsNativeCompact(runtimeIdentity: string, harnessId: HarnessId): boolean {
    if (this.nativeCompactSupport.has(runtimeIdentity)) {
      return this.nativeCompactSupport.get(runtimeIdentity) === true;
    }
    if (runtimeIdentity !== harnessId && this.nativeCompactSupport.has(harnessId)) {
      return this.nativeCompactSupport.get(harnessId) === true;
    }
    // AGY natively supports no-arg `/compact` over ACP even after a Hub restart before the first
    // `available_commands_update` arrives on the new process.
    return harnessId === "agy";
  }

  private attachSlashCommands(items: HarnessInfo[]): HarnessInfo[] {
    return items.map((item) => {
      const runtime =
        item.id === "acp"
          ? (() => {
              const allAcp = Array.from(this.runtimeSlashCommands.entries())
                .filter(([key]) => key === "acp" || key.startsWith("acp::"))
                .flatMap(([, cmds]) => cmds);
              return allAcp.length > 0 ? filterHarnessSlashCommands("acp", allAcp, "runtime") : undefined;
            })()
          : this.runtimeSlashCommands.get(item.id);
      if (runtime) {
        return areHarnessSlashCommandsEqual(item.slashCommands, runtime)
          ? item
          : { ...item, slashCommands: runtime };
      }
      if (item.slashCommands !== undefined) return item;
      const builtin = builtinSlashCommandsForHarness(item.id);
      return builtin ? { ...item, slashCommands: builtin } : item;
    });
  }

  private attachDiscoveredCustomAcpModels(items: HarnessInfo[]): HarnessInfo[] {
    if (this.discoveredCustomAcpModels.size === 0) return items;
    const ctx = this.discovery?.getAcpEnrichmentContext();
    const acpConfig = tryReadAcpConfigStatus(ctx?.hubDir ?? undefined);
    const configuredById = new Map<string, CustomAcpAgentConfig>();
    if (acpConfig.ok) {
      for (const agent of acpConfig.config.agents) {
        if (agent.enabled !== false) configuredById.set(agent.id, agent);
      }
    }
    const prevAcp = this.items?.find((x) => x.id === "acp");
    return items.map((item) => {
      if (item.id !== "acp") return item;
      const existingIds = new Set(item.models.map((m) => m.id));
      const added: HarnessInfo["models"] = [];
      for (const [agentId, discovered] of this.discoveredCustomAcpModels.entries()) {
        const agent = configuredById.get(agentId);
        const agentSample = item.models.find((m) => m.provider === agentId);
        const agentLabelPrefix = agent?.name || agentSample?.label?.split(" · ")[0] || agentId;
        for (const m of discovered) {
          const bare = m.id.trim();
          if (!bare || bare.toLowerCase() === "default") continue;
          const fullId = formatCustomAcpModelId(agentId, bare);
          if (existingIds.has(fullId)) continue;
          existingIds.add(fullId);
          const effortSpec = resolveCustomAcpModelEffort({
            bareModel: bare,
            agentId,
            modelOverride: agent?.modelEfforts?.[bare],
            agentDefaults: agent
              ? {
                  ...(agent.supportedEfforts !== undefined ? { supportedEfforts: agent.supportedEfforts } : {}),
                  ...(agent.defaultEffort ? { defaultEffort: agent.defaultEffort } : {}),
                }
              : undefined,
            capIndex: ctx?.capIndex,
          });
          added.push({
            id: fullId,
            label: `${agentLabelPrefix} · ${m.label?.trim() || bare}`,
            provider: agentId,
            tier: classifyTier(bare),
            source: "detected",
            supportedEfforts: effortSpec.supportedEfforts,
            ...(effortSpec.defaultEffort ? { defaultEffort: effortSpec.defaultEffort } : {}),
            ...(effortSpec.effortLocked ? { effortLocked: true } : {}),
          });
        }
      }
      if (added.length === 0) return item;
      const merged = [...item.models, ...added];
      if (
        prevAcp &&
        prevAcp.installed === item.installed &&
        prevAcp.executable === item.executable &&
        prevAcp.defaultModel === item.defaultModel &&
        prevAcp.note === item.note &&
        prevAcp.detectedAt === item.detectedAt &&
        areHarnessSlashCommandsEqual(prevAcp.slashCommands, item.slashCommands) &&
        prevAcp.models.length === merged.length &&
        prevAcp.models.every((pm, idx) => {
          const nm = merged[idx]!;
          return (
            pm.id === nm.id &&
            pm.label === nm.label &&
            pm.defaultEffort === nm.defaultEffort &&
            Boolean(pm.effortLocked) === Boolean(nm.effortLocked) &&
            (pm.supportedEfforts?.join(",") ?? "") === (nm.supportedEfforts?.join(",") ?? "")
          );
        })
      ) {
        return prevAcp;
      }
      return { ...item, models: merged };
    });
  }

  private publish(items: HarnessInfo[]): void {
    const enriched = this.attachDiscoveredCustomAcpModels(this.attachSlashCommands(items));
    if (enriched.length === this.items.length && enriched.every((item, i) => item === this.items[i])) return;
    this.items = enriched;
    this.options.onChange();
  }
}
