import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessId } from "../core/types.ts";

export type EnvSanitizePurpose = "agent" | "check" | "preview" | "setup" | "acp_test" | "terminal";

export interface SanitizeEnvOptions {
  purpose: EnvSanitizePurpose;
  harness?: HarnessId;
  /** Source host environment (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Explicit extra variable names or `PREFIX_*` patterns merged on top of config/env allowlists. */
  extraAllowlist?: readonly string[];
  /** Set `false` to skip reading `hub.json` `sandbox.extraEnvAllowlist`. Defaults to `true`. */
  includeHubConfig?: boolean;
  /**
   * Explicitly enable strict allowlist sanitization (used by `--untrusted-sandbox` / `MANGOSTEEN_UNTRUSTED_SANDBOX=1`).
   * When omitted, defaults to local high-trust minimal blacklist unless `MANGOSTEEN_UNTRUSTED_SANDBOX=1` is set.
   */
  strict?: boolean;
  /** Explicit overrides applied AFTER filtering (`undefined` deletes a key). */
  overrides?: Record<string, string | undefined>;
}

/** Hub-owned internal control-plane secrets stripped even in local high-trust mode. */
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

export function isStrictEnvSanitizerEnabled(baseEnv: NodeJS.ProcessEnv = process.env): boolean {
  return baseEnv.MANGOSTEEN_UNTRUSTED_SANDBOX === "1";
}

function isInternalHubSecretKey(key: string): boolean {
  if (INTERNAL_HUB_SECRET_EXACT_KEYS.has(key)) return true;
  return INTERNAL_HUB_SECRET_PREFIXES.some((prefix) => key.startsWith(prefix));
}

const BASE_POSIX_ENV_KEYS = new Set<string>([
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "PATH",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "TERM",
  "COLORTERM",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "PWD",
  "HOSTNAME",
  // Browser / Chromium locator overrides used by local tests and Playwright/Puppeteer.
  "CHROME_PATH",
  "CHROMIUM_PATH",
  "MANGOSTEEN_CHROME_PATH",
  // Windows baseline compatibility.
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
]);

/** Both uppercase and lowercase proxy + TLS trust bundle variables are explicitly preserved. */
const PROXY_AND_TLS_ENV_KEYS = new Set<string>([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "FTP_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "ftp_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "NODE_TLS_REJECT_UNAUTHORIZED",
]);

const TOOLCHAIN_EXACT_ENV_KEYS = new Set<string>([
  "GOPATH",
  "GOROOT",
  "GOENV",
  "GOMODCACHE",
  "GOCACHE",
  "GOPROXY",
  "GOSUMDB",
  "GONOSUMDB",
  "GOPRIVATE",
  "VIRTUAL_ENV",
  "DOCKER_HOST",
  "CC",
  "CXX",
  "CFLAGS",
  "CXXFLAGS",
  "LDFLAGS",
  "RUST_BACKTRACE",
  "RUST_LOG",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
]);

const TOOLCHAIN_ENV_PREFIXES: readonly string[] = [
  "XDG_",
  "LC_",
  "MISE_",
  "ASDF_",
  "NVM_",
  "FNM_",
  "BUN_",
  "NODE_",
  "NPM_",
  "npm_config_",
  "PNPM_",
  "YARN_",
  "COREPACK_",
  "VOLTA_",
  "CARGO_",
  "RUSTUP_",
  "PYENV_",
  "UV_",
  "PIP_",
  "CONDA_",
  "POETRY_",
  "RBENV_",
  "SDKMAN_",
  "JAVA_",
  "GRADLE_",
  "MAVEN_",
  "DOTNET_",
  "HOMEBREW_",
  "PLAYWRIGHT_",
  "PUPPETEER_",
  "CHROME_",
  "CHROMIUM_",
  "GIT_",
  "DENO_",
  "ZIG_",
  "CMAKE_",
  "PKG_CONFIG_",
];

/**
 * Guard against accidental credential leaks via generic toolchain prefixes
 * (e.g. `NPM_TOKEN`, `npm_config__auth`, `POETRY_PYPI_TOKEN_PYPI`, `GIT_HTTP_EXTRAHEADER`, `GIT_ASKPASS`).
 * Explicit harness auth vars and user-configured `extraAllowlist` bypass this guard intentionally.
 */
const GENERIC_SECRET_KEY_RE =
  /(?:^|_)(?:TOKEN|AUTH_?TOKEN|AUTH|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|CREDENTIALS|ASKPASS|EXTRAHEADER)(?:$|_)/i;
/**
 * Git's `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` forms an atomic tuple
 * (and `GIT_CONFIG_PARAMETERS` carries arbitrary config assignments); strip the whole group so
 * child Git commands never fail with incomplete config entries or inherit host auth headers.
 */
const SENSITIVE_TOOLCHAIN_EXACT_KEYS = new Set<string>(["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]);
const SENSITIVE_TOOLCHAIN_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"] as const;
const URL_WITH_EMBEDDED_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;

interface HarnessEnvRule {
  exact?: readonly string[];
  prefixes?: readonly string[];
}

/** Strict per-harness auth and runtime allowlist (never cross-shared between harnesses). */
const HARNESS_ENV_RULES: Readonly<Record<HarnessId, HarnessEnvRule>> = {
  codex: {
    exact: [
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_ORGANIZATION",
      "OPENAI_PROJECT",
    ],
    prefixes: ["CODEX_"],
  },
  agy: {
    exact: [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_APPLICATION_CREDENTIALS",
    ],
    prefixes: ["AGY_", "ANTIGRAVITY_", "GEMINI_"],
  },
  acp: {
    // Custom ACP agents declare their own per-agent `env` overrides in ~/.mangosteen-hub/acp.json.
  },
};

const VALID_ALLOWLIST_ENTRY_RE = /^[A-Za-z_][A-Za-z0-9_]*\*?$/;

interface CachedHubAllowlist {
  filePath: string;
  sig: string;
  entries: readonly string[];
}

let hubAllowlistCache: CachedHubAllowlist | null = null;

function resolveHubConfigPathFromEnv(baseEnv: NodeJS.ProcessEnv): string {
  const custom = baseEnv.MANGOSTEEN_HUB_DIR?.trim();
  const dir = custom ? path.resolve(custom) : path.join(os.homedir(), ".mangosteen-hub");
  return path.join(dir, "hub.json");
}

/**
 * Reads `sandbox.extraEnvAllowlist` from `~/.mangosteen-hub/hub.json` with stat caching.
 * Self-contained to avoid circular imports between `src/core/` and `src/hub/registry.ts`.
 */
export function readHubExtraEnvAllowlist(baseEnv: NodeJS.ProcessEnv = process.env): readonly string[] {
  const filePath = resolveHubConfigPathFromEnv(baseEnv);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    hubAllowlistCache = null;
    return [];
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (hubAllowlistCache && hubAllowlistCache.filePath === filePath && hubAllowlistCache.sig === sig) {
    return hubAllowlistCache.entries;
  }
  try {
    const rawText = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(rawText) as { sandbox?: { extraEnvAllowlist?: unknown } };
    const list = parsed?.sandbox?.extraEnvAllowlist;
    const entries = Array.isArray(list)
      ? list
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter((item) => item.length > 0 && item.length <= 128 && VALID_ALLOWLIST_ENTRY_RE.test(item))
      : [];
    hubAllowlistCache = { filePath, sig, entries };
    return entries;
  } catch {
    hubAllowlistCache = null;
    return [];
  }
}

export function parseEnvAllowlistString(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 128 && VALID_ALLOWLIST_ENTRY_RE.test(s));
}

function matchesAllowlistPatterns(key: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (pat.endsWith("*")) {
      const prefix = pat.slice(0, -1);
      if (prefix && key.startsWith(prefix)) return true;
    } else if (key === pat) {
      return true;
    }
  }
  return false;
}

function matchesHarnessRule(key: string, harness: HarnessId): boolean {
  const rule = HARNESS_ENV_RULES[harness];
  if (!rule) return false;
  if (rule.exact?.includes(key)) return true;
  if (rule.prefixes?.some((prefix) => key.startsWith(prefix))) return true;
  return false;
}

/**
 * Builds the child environment for subprocesses (Agents, Checks, Preview, Worktree setup,
 * custom ACP probes, and PTY terminals).
 *
 * - Default (Local High-Trust Minimal Blacklist): preserves host developer toolchain,
 *   SSH agent, authenticated proxies, cloud/package credentials, and MCP API keys while
 *   stripping Mangosteen Hub's own internal control-plane secret env vars.
 * - Strict Mode (`options.strict === true` or `MANGOSTEEN_UNTRUSTED_SANDBOX=1`): applies
 *   the legacy strict allowlist + credential-key scrubbing for untrusted multi-tenant runs.
 */
export function buildSanitizedChildEnv(options: SanitizeEnvOptions): Record<string, string | undefined> {
  const source = options.baseEnv ?? process.env;
  const strict = options.strict ?? isStrictEnvSanitizerEnabled(source);

  if (!strict) {
    const out: Record<string, string | undefined> = {};
    for (const [key, val] of Object.entries(source)) {
      if (val === undefined) continue;
      if (isInternalHubSecretKey(key)) continue;
      out[key] = val;
    }
    if (options.overrides) {
      for (const [key, val] of Object.entries(options.overrides)) {
        if (val === undefined) {
          delete out[key];
        } else {
          out[key] = val;
        }
      }
    }
    return out;
  }

  const extraPatterns: string[] = [
    ...parseEnvAllowlistString(source.MANGOSTEEN_EXTRA_ENV_ALLOWLIST),
    ...(options.includeHubConfig !== false ? readHubExtraEnvAllowlist(source) : []),
    ...(options.extraAllowlist ?? []).filter((s) => VALID_ALLOWLIST_ENTRY_RE.test(s)),
  ];
  const allowTestMocks = options.purpose === "agent" && source.MANGOSTEEN_TEST_ISOLATED_HUB === "1";

  const out: Record<string, string | undefined> = {};
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    if (isInternalHubSecretKey(key)) continue;
    let allowed = false;
    if (BASE_POSIX_ENV_KEYS.has(key)) {
      allowed = true;
    } else if (
      (PROXY_AND_TLS_ENV_KEYS.has(key) || TOOLCHAIN_EXACT_ENV_KEYS.has(key)) &&
      !URL_WITH_EMBEDDED_CREDENTIALS_RE.test(val)
    ) {
      allowed = true;
    } else if (options.purpose === "terminal" && key === "SSH_AUTH_SOCK") {
      allowed = true;
    } else if (
      TOOLCHAIN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
      !GENERIC_SECRET_KEY_RE.test(key) &&
      !SENSITIVE_TOOLCHAIN_EXACT_KEYS.has(key) &&
      !SENSITIVE_TOOLCHAIN_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
      !URL_WITH_EMBEDDED_CREDENTIALS_RE.test(val)
    ) {
      allowed = true;
    } else if (options.purpose === "agent" && options.harness && matchesHarnessRule(key, options.harness)) {
      allowed = true;
    } else if (allowTestMocks && key.startsWith("MOCK_")) {
      allowed = true;
    } else if (extraPatterns.length > 0 && matchesAllowlistPatterns(key, extraPatterns)) {
      allowed = true;
    }
    if (allowed) {
      out[key] = val;
    }
  }

  if (options.overrides) {
    for (const [key, val] of Object.entries(options.overrides)) {
      if (val === undefined) {
        delete out[key];
      } else {
        out[key] = val;
      }
    }
  }
  return out;
}
