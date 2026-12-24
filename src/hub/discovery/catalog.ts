import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ReasoningEffort } from "../types.ts";
import {
  isReasoningEffort,
  REVIEW_TOKEN_RE,
  type RawModelSpec,
} from "./capabilities.ts";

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
        // Preserve explicit empty arrays (`[]`) so non-reasoning models are marked unsupported
        // instead of falling back to generic configurable efforts.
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
          ...(efforts !== undefined ? { supportedEfforts: efforts } : {}),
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
  const watchFiles = [
    path.join(homeDir, ".codex/models_cache.json"),
    path.join(homeDir, ".codex/config.toml"),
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
