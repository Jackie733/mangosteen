import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RunBillingMode } from "../../core/types.ts";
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

function resolveCodexHomeDir(homeDir: string, env: Record<string, string | undefined> = process.env): string {
  const custom = env.CODEX_HOME?.trim();
  return custom || path.join(homeDir, ".codex");
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Positively verifies whether Codex CLI is running in ChatGPT subscription mode.
 * Any API key env var, non-ChatGPT auth_mode/provider, or missing/unreadable auth.json
 * fails closed to `"api"`.
 */
export function detectCodexBillingMode(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): RunBillingMode {
  if (env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim()) {
    return "api";
  }
  const codexHome = resolveCodexHomeDir(homeDir, env);
  try {
    const cfgPath = path.join(codexHome, "config.toml");
    if (fs.existsSync(cfgPath)) {
      const toml = fs.readFileSync(cfgPath, "utf8");
      const prefAuth = /^\s*preferred_auth_method\s*=\s*"([^"]+)"/m.exec(toml)?.[1]?.trim().toLowerCase();
      if (prefAuth && prefAuth !== "chatgpt" && prefAuth !== "chatgpt_auth_tokens") {
        return "api";
      }
      const provider = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(toml)?.[1]?.trim().toLowerCase();
      if (provider && provider !== "openai" && provider !== "chatgpt") {
        return "api";
      }
    }
  } catch {
    // Unreadable config falls through to auth.json check (still fails closed if auth.json is absent).
  }

  const auth = readJsonObjectSafe(path.join(codexHome, "auth.json"));
  if (!auth) return "api";

  const hasStoredApiKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim().length > 0;
  if (typeof auth.auth_mode === "string") {
    const mode = auth.auth_mode.trim().toLowerCase();
    if ((mode === "chatgpt" || mode === "chatgpt_auth_tokens") && !hasStoredApiKey) {
      return "subscription";
    }
    return "api";
  }

  // Legacy Codex auth.json without explicit auth_mode: require OAuth tokens and no stored API key.
  const tokens =
    auth.tokens && typeof auth.tokens === "object" && !Array.isArray(auth.tokens)
      ? (auth.tokens as Record<string, unknown>)
      : null;
  if (
    !hasStoredApiKey &&
    tokens &&
    ((typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0) ||
      (typeof tokens.id_token === "string" && tokens.id_token.trim().length > 0) ||
      (typeof tokens.refresh_token === "string" && tokens.refresh_token.trim().length > 0))
  ) {
    return "subscription";
  }
  return "api";
}

const AGY_API_AUTH_TYPES = new Set(["gemini-api-key", "api-key", "apikey", "api", "vertex-ai", "vertex"]);
const AGY_SUBSCRIPTION_AUTH_TYPES = new Set([
  "oauth-personal",
  "login-with-google",
  "google-account",
  "antigravity",
  "subscription",
  "oauth",
]);

function extractNestedAuthType(obj: Record<string, unknown>): string | null {
  const direct = [obj.selectedAuthType, obj.authMode, obj.auth_mode, obj.type].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (direct) return direct.trim().toLowerCase();
  const sec = obj.security && typeof obj.security === "object" ? (obj.security as Record<string, unknown>) : null;
  const auth = sec?.auth && typeof sec.auth === "object" ? (sec.auth as Record<string, unknown>) : null;
  if (typeof auth?.selectedType === "string" && auth.selectedType.trim()) {
    return auth.selectedType.trim().toLowerCase();
  }
  return null;
}

/**
 * Positively verifies whether AGY CLI is using subscription/OAuth account billing.
 * Any Gemini/Google API key or Vertex AI env/setting, or unverified auth state,
 * fails closed to `"api"`.
 */
export function detectAgyBillingMode(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): RunBillingMode {
  if (
    env.GEMINI_API_KEY?.trim() ||
    env.GOOGLE_API_KEY?.trim() ||
    env.ANTIGRAVITY_API_KEY?.trim() ||
    /^(1|true|yes)$/i.test(env.GOOGLE_GENAI_USE_VERTEXAI?.trim() ?? "")
  ) {
    return "api";
  }

  const settingsPaths = [
    path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
    path.join(homeDir, ".gemini", "settings.json"),
  ];
  let verifiedSubscriptionBySetting = false;
  for (const settingsPath of settingsPaths) {
    const parsed = readJsonObjectSafe(settingsPath);
    if (!parsed) continue;
    const authType = extractNestedAuthType(parsed);
    if (!authType) continue;
    if (AGY_API_AUTH_TYPES.has(authType)) return "api";
    if (AGY_SUBSCRIPTION_AUTH_TYPES.has(authType)) {
      verifiedSubscriptionBySetting = true;
    }
  }

  const authPaths = [
    path.join(homeDir, ".gemini", "antigravity-cli", "auth.json"),
    path.join(homeDir, ".gemini", "oauth_creds.json"),
  ];
  for (const authPath of authPaths) {
    const parsed = readJsonObjectSafe(authPath);
    if (!parsed) continue;
    const hasApiKey =
      (typeof parsed.apiKey === "string" && parsed.apiKey.trim().length > 0) ||
      (typeof parsed.api_key === "string" && parsed.api_key.trim().length > 0) ||
      (typeof parsed.GEMINI_API_KEY === "string" && parsed.GEMINI_API_KEY.trim().length > 0);
    if (hasApiKey) return "api";
    const authType = extractNestedAuthType(parsed);
    if (authType && AGY_API_AUTH_TYPES.has(authType)) return "api";
    if (authType && AGY_SUBSCRIPTION_AUTH_TYPES.has(authType)) return "subscription";
    const hasOAuthToken =
      (typeof parsed.refresh_token === "string" && parsed.refresh_token.trim().length > 0) ||
      (typeof parsed.access_token === "string" && parsed.access_token.trim().length > 0);
    if (hasOAuthToken) return "subscription";
  }

  return verifiedSubscriptionBySetting ? "subscription" : "api";
}

/** Returns a lightweight fingerprint of local CLI model & auth caches to detect external updates. */
export function getLocalCatalogFingerprint(
  homeDir = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): string {
  const codexHome = resolveCodexHomeDir(homeDir, env);
  const watchFiles = [
    path.join(codexHome, "models_cache.json"),
    path.join(codexHome, "config.toml"),
    path.join(codexHome, "auth.json"),
    path.join(homeDir, ".gemini", "settings.json"),
    path.join(homeDir, ".gemini", "oauth_creds.json"),
    path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
    path.join(homeDir, ".gemini", "antigravity-cli", "auth.json"),
  ];
  const envFlags = [
    Boolean(env.OPENAI_API_KEY?.trim()),
    Boolean(env.CODEX_API_KEY?.trim()),
    Boolean(env.GEMINI_API_KEY?.trim()),
    Boolean(env.GOOGLE_API_KEY?.trim()),
    Boolean(env.ANTIGRAVITY_API_KEY?.trim()),
    /^(1|true|yes)$/i.test(env.GOOGLE_GENAI_USE_VERTEXAI?.trim() ?? ""),
    codexHome,
  ].join(",");
  return `${envFlags}|${watchFiles
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return `${Math.round(st.mtimeMs)}:${st.size}`;
      } catch {
        return "0";
      }
    })
    .join("|")}`;
}
