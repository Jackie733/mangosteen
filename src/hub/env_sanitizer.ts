import type { HarnessId } from "../core/types.ts";

export type EnvSanitizePurpose = "agent" | "check" | "preview" | "setup" | "acp_test" | "terminal";

export interface SanitizeEnvOptions {
  purpose: EnvSanitizePurpose;
  harness?: HarnessId;
  /** Source host environment (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Explicit overrides applied AFTER filtering (`undefined` deletes a key). */
  overrides?: Record<string, string | undefined>;
}

/** Hub-owned internal control-plane & managed integration secrets stripped from all child subprocesses. */
const INTERNAL_HUB_SECRET_EXACT_KEYS = new Set<string>([
  "MANGOSTEEN_AUTH_TOKEN",
  "MANGOSTEEN_AUTH_PASSWORD",
  "MANGOSTEEN_SESSION_SECRET",
  "MANGOSTEEN_NODE_TOKEN",
  "MANGOSTEEN_FEISHU_APP_SECRET",
  "MANGOSTEEN_FEISHU_ENCRYPT_KEY",
  "MANGOSTEEN_FEISHU_VERIFICATION_TOKEN",
  "MANGOSTEEN_WEBHOOK_SECRET",
]);

const INTERNAL_HUB_SECRET_PREFIXES = ["MANGOSTEEN_HUB_SECRET"] as const;

function isInternalHubSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    INTERNAL_HUB_SECRET_EXACT_KEYS.has(upper) ||
    INTERNAL_HUB_SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/**
 * Ensures localhost addresses bypass any inherited HTTP_PROXY so local bridges
 * (preview servers, local services) never route via proxy.
 */
export function buildLocalNoProxyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const existing = (baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? "").trim();
  const entries = existing ? existing.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!entries.includes(host)) entries.push(host);
  }
  const value = entries.join(",");
  return { NO_PROXY: value, no_proxy: value };
}

/**
 * Builds child subprocess environment using local high-trust minimal blacklisting:
 * preserves host developer toolchains, SSH agent, proxies, cloud/package credentials,
 * and MCP API keys while stripping Mangosteen Hub's own internal control-plane secrets.
 * On Windows, merges keys case-insensitively so overrides like `PATH` cleanly replace `Path`.
 */
export function buildSanitizedChildEnv(
  options: SanitizeEnvOptions & { platform?: NodeJS.Platform },
): Record<string, string | undefined> {
  const platform = options.platform ?? process.platform;
  const caseInsensitive = platform === "win32";
  const source = options.baseEnv ?? process.env;
  const out: Record<string, string | undefined> = {};
  const keyByLower = new Map<string, string>();

  for (const [key, val] of Object.entries(source)) {
    if (val === undefined || isInternalHubSecretKey(key)) continue;
    if (caseInsensitive) {
      const lower = key.toLowerCase();
      const prev = keyByLower.get(lower);
      if (prev && prev !== key) delete out[prev];
      keyByLower.set(lower, key);
    }
    out[key] = val;
  }
  if (options.overrides) {
    for (const [key, val] of Object.entries(options.overrides)) {
      if (caseInsensitive) {
        const lower = key.toLowerCase();
        const prev = keyByLower.get(lower);
        if (prev && prev !== key) delete out[prev];
        if (val === undefined) {
          keyByLower.delete(lower);
        } else {
          keyByLower.set(lower, key);
        }
      }
      if (val === undefined) {
        delete out[key];
      } else {
        out[key] = val;
      }
    }
  }
  return out;
}
