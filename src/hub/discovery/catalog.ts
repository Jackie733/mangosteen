import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ReasoningEffort } from "../types.ts";
import {
  isReasoningEffort, REVIEW_TOKEN_RE, sortEfforts, upsertCapability,
  type CapabilityIndex, type ModelCapabilityMeta, type RawModelSpec,
} from "./capabilities.ts";

export const OMP_EFFORTS: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max", "auto"];

export const AGY_DEFAULT_MODELS: RawModelSpec[] = [
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
  { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
  { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
  { id: "gemini-pro-orchestrator-g1-pro", label: "Orchestrator (Argon)" },
  { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
  { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
];

export function parseCodexModels(homeDir: string): { models: RawModelSpec[]; defaultModel: string | null; fromCache: boolean } {
  const models: RawModelSpec[] = [];
  let defaultModel: string | null = null;
  try {
    const cachePath = path.join(homeDir, ".codex/models_cache.json");
    if (fs.existsSync(cachePath)) {
      const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
        models?: Array<{
          slug?: string;
          id?: string;
          display_name?: string;
          description?: string;
          priority?: number;
          visibility?: string;
          context_window?: number;
          default_reasoning_level?: string;
          supported_reasoning_levels?: Array<{ effort?: string }>;
        }>;
      };
      const list = Array.isArray(raw.models) ? raw.models : [];
      for (const item of list) {
        const slug = (item.slug ?? item.id)?.trim();
        if (!slug) continue;
        const efforts = Array.isArray(item.supported_reasoning_levels)
          ? item.supported_reasoning_levels.map((e) => e.effort).filter(isReasoningEffort)
          : undefined;
        const defEffort = isReasoningEffort(item.default_reasoning_level) ? item.default_reasoning_level : undefined;
        const desc = typeof item.description === "string" ? item.description : "";
        const isLegacy =
          /\b(previous generation|legacy|deprecated)\b/i.test(desc) ||
          (item.visibility === "hide" && !REVIEW_TOKEN_RE.test(slug));
        models.push({
          id: slug,
          provider: "openai-codex",
          ...(item.display_name ? { label: item.display_name } : {}),
          ...(typeof item.context_window === "number" && item.context_window > 0
            ? { contextWindow: item.context_window }
            : {}),
          ...(efforts && efforts.length > 0 ? { supportedEfforts: efforts } : {}),
          ...(defEffort ? { defaultEffort: defEffort } : {}),
          ...(typeof item.priority === "number" ? { priority: item.priority } : {}),
          ...(isLegacy ? { isLegacy: true } : {}),
        });
      }
    }
  } catch {
    // Ignore malformed codex cache.
  }
  try {
    const cfgPath = path.join(homeDir, ".codex/config.toml");
    if (fs.existsSync(cfgPath)) {
      const toml = fs.readFileSync(cfgPath, "utf8");
      const m = /^model\s*=\s*"([^"]+)"/m.exec(toml);
      if (m?.[1]) defaultModel = m[1];
    }
  } catch {
    // Ignore unreadable codex config.
  }

  if (models.length === 0) {
    const fallbackEfforts: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
    return {
      models: [
        { id: "gpt-6.2-sol", supportedEfforts: [...fallbackEfforts, "ultra"], defaultEffort: "low", priority: 1 },
        { id: "gpt-6.2-astra", supportedEfforts: [...fallbackEfforts, "ultra"], defaultEffort: "low", priority: 2 },
        { id: "gpt-6.1-terra", supportedEfforts: [...fallbackEfforts, "ultra"], defaultEffort: "low", priority: 3 },
        { id: "codex-auto-review", supportedEfforts: fallbackEfforts, defaultEffort: "medium", priority: 12 },
      ],
      defaultModel,
      fromCache: false,
    };
  }
  return { models, defaultModel, fromCache: true };
}

export function parseOmpDefaultModel(homeDir: string): string | null {
  try {
    const cfgPath = path.join(homeDir, ".omp/agent/config.yml");
    if (!fs.existsSync(cfgPath)) return null;
    const yml = fs.readFileSync(cfgPath, "utf8");
    const m = /default:\s*([^\s#]+)/m.exec(yml);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

interface OmpSqliteCatalog {
  ompModels: RawModelSpec[];
  capabilityIndex: CapabilityIndex;
}

interface RawModelsDbItem {
  id?: string;
  name?: string;
  reasoning?: boolean;
  int?: number;
  priority?: number;
  contextWindow?: number;
  context_window?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cache_read?: number; cache_write?: number };
  thinking?: { efforts?: unknown[] };
}


export function readOmpSqliteCatalog(homeDir: string): OmpSqliteCatalog {
  const ompModels: RawModelSpec[] = [];
  const capabilityIndex: CapabilityIndex = {
    byProviderAndId: new Map(),
    byCanonicalId: new Map(),
  };

  const agentDbPath = path.join(homeDir, ".omp/agent/agent.db");
  const modelsDbPath = path.join(homeDir, ".omp/agent/models.db");

  const activeProviders = new Set<string>();
  const usedModelKeys: string[] = [];

  if (fs.existsSync(agentDbPath)) {
    let agentDb: Database | null = null;
    try {
      agentDb = new Database(agentDbPath, { readonly: true });
      const creds = agentDb
        .query("SELECT provider, disabled_cause FROM auth_credentials WHERE disabled_cause IS NULL")
        .all() as Array<{ provider?: string }>;
      for (const row of creds) {
        if (row.provider) activeProviders.add(row.provider);
      }
      const usages = agentDb
        .query("SELECT model_key FROM model_usage ORDER BY last_used_at DESC LIMIT 40")
        .all() as Array<{ model_key?: string }>;
      for (const row of usages) {
        if (row.model_key && row.model_key.includes("/")) usedModelKeys.push(row.model_key);
      }
      const perfs = agentDb
        .query("SELECT model_key FROM model_perf ORDER BY updated_at DESC LIMIT 30")
        .all() as Array<{ model_key?: string }>;
      for (const row of perfs) {
        if (row.model_key && row.model_key.includes("/")) usedModelKeys.push(row.model_key);
      }
    } catch {
      // Ignore unreadable agent.db
    } finally {
      try {
        agentDb?.close();
      } catch {
        // ignore
      }
    }
  }

  for (const key of usedModelKeys) {
    const slashIdx = key.indexOf("/");
    const provider = slashIdx > 0 ? key.slice(0, slashIdx) : "omp";
    ompModels.push({ id: key, provider, supportedEfforts: OMP_EFFORTS });
  }

  if (fs.existsSync(modelsDbPath)) {
    let modelsDb: Database | null = null;
    try {
      modelsDb = new Database(modelsDbPath, { readonly: true });
      const rows = modelsDb
        .query("SELECT provider_id, models FROM model_cache ORDER BY updated_at DESC")
        .all() as Array<{ provider_id: string; models: string }>;
      const seenProviderBase = new Set<string>();

      const hasDeepseekUsage = usedModelKeys.some((k) => k.startsWith("deepseek/"));
      for (const row of rows) {
        const baseProvider = row.provider_id.split(":")[0]!;
        if (seenProviderBase.has(baseProvider)) continue;
        seenProviderBase.add(baseProvider);

        let parsed: RawModelsDbItem[] = [];
        try {
          parsed = JSON.parse(row.models) as RawModelsDbItem[];
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;

        for (const m of parsed) {
          if (!m.id || m.id.includes("image") || m.id.startsWith("tab_")) continue;
          const efforts = Array.isArray(m.thinking?.efforts)
            ? sortEfforts(m.thinking!.efforts.filter(isReasoningEffort))
            : undefined;
          const hasCost =
            m.cost && typeof m.cost.input === "number" && typeof m.cost.output === "number";
          const cacheReadRaw = m.cost?.cacheRead ?? m.cost?.cache_read;
          const cacheWriteRaw = m.cost?.cacheWrite ?? m.cost?.cache_write;
          const cost = hasCost
            ? {
                input: m.cost!.input!,
                output: m.cost!.output!,
                ...(typeof cacheReadRaw === "number" ? { cacheRead: cacheReadRaw } : {}),
                ...(typeof cacheWriteRaw === "number" ? { cacheWrite: cacheWriteRaw } : {}),
              }
            : undefined;
          const rawCtx = m.contextWindow ?? m.context_window;
          const contextWindow = typeof rawCtx === "number" && rawCtx > 0 ? Math.floor(rawCtx) : undefined;
          // google-antigravity entries use 0/0 cost as placeholder for subscription-bundled models.
          const isFree =
            /-free$/i.test(m.id) ||
            Boolean(hasCost && cost!.input === 0 && cost!.output === 0 && baseProvider !== "google-antigravity");

          const meta: ModelCapabilityMeta = {
            ...(typeof m.int === "number" && Number.isFinite(m.int) ? { intelligence: m.int } : {}),
            ...(cost ? { cost } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(isFree ? { isFree: true } : {}),
            ...(typeof m.priority === "number" ? { priority: m.priority } : {}),
            ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
            ...(m.reasoning === false
              ? { supportedEfforts: [] }
              : efforts && efforts.length > 0
                ? { supportedEfforts: efforts }
                : {}),
          };
          upsertCapability(capabilityIndex, baseProvider, m.id, meta);

          const isActive =
            activeProviders.has(baseProvider) ||
            (baseProvider === "deepseek" && hasDeepseekUsage);
          if (isActive) {
            ompModels.push({
              id: `${baseProvider}/${m.id}`,
              label: m.name ? `${baseProvider} · ${m.name}` : undefined,
              provider: baseProvider,
              supportedEfforts: m.reasoning === false ? [] : (efforts && efforts.length > 0 ? efforts : OMP_EFFORTS),
            });
          }
        }
      }
    } catch {
      // Ignore unreadable models.db
    } finally {
      try {
        modelsDb?.close();
      } catch {
        // ignore
      }
    }
  }

  return { ompModels, capabilityIndex };
}

export function parseAgyCliOutput(stdout: string): RawModelSpec[] {
  // Strip ANSI escape codes and carriage returns produced by spinner
  const clean = stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "\n");
  const out: RawModelSpec[] = [];
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.includes("Fetching available models")) continue;
    const match = /^([a-z0-9][a-z0-9._-]+)(?:(?:\t+|\s{2,})(.+))?$/i.exec(line);
    if (!match) continue;
    const id = match[1]!.trim();
    const label = match[2]?.trim();
    out.push({
      id,
      ...(label ? { label } : {}),
      provider: "google-antigravity",
    });
  }
  return out;
}

/** Returns a lightweight fingerprint of local CLI model caches to detect external updates. */
export function getLocalCatalogFingerprint(homeDir = os.homedir()): string {
  // Exclude ~/.omp/agent/agent.db: OMP writes telemetry/usage rows on every run, which
  // would otherwise invalidate the fingerprint and respawn external CLIs after every run.
  const watchFiles = [
    path.join(homeDir, ".codex/models_cache.json"),
    path.join(homeDir, ".codex/config.toml"),
    path.join(homeDir, ".omp/agent/models.db"),
    path.join(homeDir, ".omp/agent/config.yml"),
  ];
  return watchFiles
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return `${Math.round(st.mtimeMs)}:${st.size}`;
      } catch {
        return "0";
      }
    })
    .join("|");
}
