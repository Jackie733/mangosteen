import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson, readJsonStrict } from "../core/fs.ts";
import { encodeScryptSecret, verifyScryptSecret } from "../core/scrypt.ts";
import { resolveHubDir } from "../hub/registry.ts";

/**
 * LAN access credentials and session gating.
 *
 * Trust boundary: same-user loopback clients (CLI, MCP, deploy checks) stay
 * frictionless; any non-loopback client must present a session cookie (browser login) or
 * `Authorization: Bearer <password|session>` (scripts). Loopback exemption
 * additionally requires a loopback/Host-bound hostname so DNS-rebinding pages cannot ride it.
 * Credentials live in `<hubDir>/auth.json` (0600 inside the 0700 hubDir); only a scrypt hash
 * is stored, never the plaintext password.
 */

export const SESSION_COOKIE = "mgs_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 60_000;
const MAX_LOGIN_FAILURE_ENTRIES = 4096;
const AUTH_FILE_MAX_BYTES = 16 * 1024;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

interface AuthFile {
  schemaVersion: 1;
  passwordHash: string;
  sessionSecret: string;
}

export function authFilePath(hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "auth.json");
}

function readAuthFile(hubDir: string): AuthFile | null {
  const file = authFilePath(hubDir);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的访问凭据: ${file}`);
  }
  const raw = readJsonStrict<Partial<AuthFile>>(file, AUTH_FILE_MAX_BYTES);
  if (raw.schemaVersion !== 1 || typeof raw.passwordHash !== "string" || typeof raw.sessionSecret !== "string") {
    throw new MangosteenError("corrupt_record", `访问凭据损坏: ${file}；运行 mgs service password 重置`);
  }
  return { schemaVersion: 1, passwordHash: raw.passwordHash, sessionSecret: raw.sessionSecret };
}

function writeAuthFile(hubDir: string, file: AuthFile): void {
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  atomicWriteJson(authFilePath(hubDir), file, 0o600);
}

function generatePassword(): string {
  return String(randomInt(100_000, 1_000_000));
}

const encodePasswordHash = encodeScryptSecret;
const verifyPasswordHash = verifyScryptSecret;

/** Idempotently creates LAN credentials; returns the plaintext only on first creation. */
export function ensureAuthCredentials(hubDir: string = resolveHubDir()): { created: boolean; password: string | null } {
  if (readAuthFile(hubDir)) return { created: false, password: null };
  const password = generatePassword();
  writeAuthFile(hubDir, {
    schemaVersion: 1,
    passwordHash: encodePasswordHash(password),
    sessionSecret: randomBytes(32).toString("hex"),
  });
  return { created: true, password };
}

/** Generates a new password; the session secret is preserved so existing logins stay valid. */
export function resetAuthPassword(hubDir: string = resolveHubDir()): { password: string } {
  const existing = readAuthFile(hubDir);
  const password = generatePassword();
  writeAuthFile(hubDir, {
    schemaVersion: 1,
    passwordHash: encodePasswordHash(password),
    sessionSecret: existing?.sessionSecret ?? randomBytes(32).toString("hex"),
  });
  return { password };
}

/** Always reads fresh so a CLI password reset takes effect without restarting the Hub. */
export function verifyLoginPassword(password: string, hubDir: string = resolveHubDir()): boolean {
  if (!password) return false;
  const file = readAuthFile(hubDir);
  return file ? verifyPasswordHash(password, file.passwordHash) : false;
}

function signPayload(payload: string, secretHex: string): string {
  return createHmac("sha256", Buffer.from(secretHex, "hex")).update(payload).digest("hex");
}

export function issueSessionToken(hubDir: string = resolveHubDir()): string {
  const file = readAuthFile(hubDir);
  if (!file) throw new MangosteenError("execution_failed", "尚未生成访问凭据；运行 mgs service password");
  const payload = `v1.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${signPayload(payload, file.sessionSecret)}`;
}

export function isSecureRequest(req: Request): boolean {
  const forwardedProto = req.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto) {
    return forwardedProto === "https";
  }
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function sessionCookieHeader(token: string, options?: { secure?: boolean }): string {
  const secure = options?.secure ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}

export function expiredSessionCookieHeader(options?: { secure?: boolean }): string {
  const secure = options?.secure ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function parseCookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

function verifyTokenWithSecret(token: string, secretHex: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expiry = Number(parts[1]);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) return false;
  const actual = parts[2]!;
  if (!HEX_SHA256_RE.test(actual)) return false;
  const expected = signPayload(`v1.${parts[1]}`, secretHex);
  if (actual.length !== expected.length) return false;
  const actualBuf = Buffer.from(actual, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function readAuthFileStatSig(hubDir: string): string | null {
  const file = authFilePath(hubDir);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

const HUB_SESSION_TOKEN_SHAPE_RE = /^v1\.\d+\.[0-9a-f]{64}$/i;

/**
 * Returns a stat-checked predicate identifying whether an HTTP `Authorization` header carries
 * a Mangosteen Hub credential (session token or Hub password). Used by the remote preview proxy
 * so Hub credentials are never leaked to preview servers while upstream app auth (e.g. Basic or
 * app-specific Bearer tokens) continues to work.
 */
export function createHubAuthorizationMatcher(
  hubDir: string = resolveHubDir(),
): (authorizationHeader: string | null) => boolean {
  let cachedSig = readAuthFileStatSig(hubDir);
  let cached = cachedSig ? readAuthFile(hubDir) : null;
  const getActiveAuth = (): AuthFile | null => {
    const sig = readAuthFileStatSig(hubDir);
    if (sig !== cachedSig) {
      cachedSig = sig;
      cached = sig ? readAuthFile(hubDir) : null;
    }
    return cached;
  };
  return (authorizationHeader) => {
    if (!authorizationHeader) return false;
    if (!authorizationHeader.toLowerCase().startsWith("bearer ")) return false;
    const bearer = authorizationHeader.slice(7).trim();
    if (!bearer) return false;
    // Strip anything matching the Hub session token format (even if expired) so Hub tokens never leak.
    if (HUB_SESSION_TOKEN_SHAPE_RE.test(bearer)) return true;
    const active = getActiveAuth();
    if (!active) return false;
    if (verifyTokenWithSecret(bearer, active.sessionSecret)) return true;
    return verifyPasswordHash(bearer, active.passwordHash);
  };
}

/** Stat-checked secret verifier; honors auth.json rotation/deletion and enforces login lockout on Bearer passwords. */
export function createSessionVerifier(
  hubDir: string = resolveHubDir(),
): (req: Request, remoteAddress?: string | null) => boolean {
  let cachedSig = readAuthFileStatSig(hubDir);
  let cached = cachedSig ? readAuthFile(hubDir) : null;
  const getActiveAuth = (): AuthFile | null => {
    const sig = readAuthFileStatSig(hubDir);
    if (sig !== cachedSig) {
      cachedSig = sig;
      cached = sig ? readAuthFile(hubDir) : null;
    }
    return cached;
  };
  const verifyToken = (token: string): boolean => {
    const active = getActiveAuth();
    return Boolean(active && verifyTokenWithSecret(token, active.sessionSecret));
  };
  return (req, remoteAddress) => {
    const cookie = parseCookieValue(req.headers.get("cookie"), SESSION_COOKIE);
    if (cookie && verifyToken(cookie)) return true;
    const authorization = req.headers.get("authorization");
    if (authorization?.toLowerCase().startsWith("bearer ")) {
      const bearer = authorization.slice(7).trim();
      if (!bearer) return false;
      if (verifyToken(bearer)) return true;
      if (loginLockRemainingMs(remoteAddress) > 0) return false;
      const active = getActiveAuth();
      if (active && verifyPasswordHash(bearer, active.passwordHash)) {
        clearLoginFailures(remoteAddress);
        return true;
      }
      recordLoginFailure(remoteAddress);
    }
    return false;
  };
}

export function isLoopbackBind(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "::1" || h.startsWith("127.");
}

/**
 * Loopback peers are trusted only when the Host header is a loopback literal or the bound
 * hostname. A DNS-rebinding page always sends its own domain as Host, so it fails this check
 * and falls through to password authentication.
 */
export function isLocalRequest(
  remoteAddress: string | null | undefined,
  hostHeader: string | null,
  bindHostname: string,
): boolean {
  if (!remoteAddress) return false;
  const addr = remoteAddress.toLowerCase();
  if (!(addr.startsWith("127.") || addr === "::1" || addr === "::ffff:127.0.0.1")) return false;
  if (!hostHeader) return false;
  let host: string;
  try {
    host = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, "");
  const bind = bindHostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === bind;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** Parses `MANGOSTEEN_ALLOW_ORIGINS` (comma separated) for reverse proxies that rewrite `Host`. */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(normalizeOrigin)
    .filter((item): item is string => item !== null);
  return Array.from(new Set(origins));
}

/** The origin the browser addressed: `Host` plus the scheme a TLS-terminating proxy reports. */
function requestedOrigin(req: Request): string | null {
  const url = new URL(req.url);
  const host = req.headers.get("host")?.trim() || url.host;
  const scheme = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() || url.protocol.replace(":", "");
  return normalizeOrigin(`${scheme}://${host}`);
}

/**
 * Rejects browser requests issued by another origin before authentication.
 *
 * Loopback requests skip the password, and the LAN session cookie is `SameSite=Lax`, which a page on
 * another port of the same host (e.g. an agent-built dev preview) still counts as same-site. A
 * `text/plain` POST needs no CORS preflight, so without this check any page opened in the user's
 * browser could drive the Hub API or subscribe to the event stream. Browsers always send `Origin`
 * on WebSocket handshakes and on non-GET fetches; non-browser clients (CLI, scripts) send neither
 * `Origin` nor `Sec-Fetch-Site` and pass.
 */
export function isCrossOriginRequest(req: Request, allowedOrigins: readonly string[] = []): boolean {
  const rawOrigin = req.headers.get("origin");
  if (rawOrigin !== null) {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) return true;
    if (origin === requestedOrigin(req)) return false;
    return !allowedOrigins.includes(origin);
  }
  if (SAFE_METHODS.has(req.method.toUpperCase())) return false;
  const site = req.headers.get("sec-fetch-site")?.toLowerCase();
  return site === "cross-site" || site === "same-site";
}

const loginFailures = new Map<string, { count: number; lockedUntil: number; lastFailureAt: number }>();

export function loginLockRemainingMs(remoteAddress: string | null | undefined): number {
  const key = remoteAddress ?? "unknown";
  const entry = loginFailures.get(key);
  if (!entry) return 0;
  const now = Date.now();
  if (entry.lockedUntil <= 0) {
    if (now - entry.lastFailureAt > LOGIN_LOCKOUT_MS) {
      loginFailures.delete(key);
    }
    return 0;
  }
  const remaining = entry.lockedUntil - now;
  if (remaining <= 0) {
    loginFailures.delete(key);
    return 0;
  }
  return remaining;
}

export function recordLoginFailure(remoteAddress: string | null | undefined): void {
  const key = remoteAddress ?? "unknown";
  const now = Date.now();
  const prev = loginFailures.get(key);
  const entry =
    prev && now - prev.lastFailureAt <= LOGIN_LOCKOUT_MS
      ? prev
      : { count: 0, lockedUntil: 0, lastFailureAt: now };
  entry.count += 1;
  entry.lastFailureAt = now;
  if (entry.count >= MAX_LOGIN_FAILURES) entry.lockedUntil = now + LOGIN_LOCKOUT_MS;
  loginFailures.delete(key);
  loginFailures.set(key, entry);
  if (loginFailures.size > MAX_LOGIN_FAILURE_ENTRIES) {
    for (const [k, v] of loginFailures) {
      if (loginFailures.size <= MAX_LOGIN_FAILURE_ENTRIES) break;
      if (v.lockedUntil <= now && now - v.lastFailureAt > LOGIN_LOCKOUT_MS) {
        loginFailures.delete(k);
      }
    }
    if (loginFailures.size > MAX_LOGIN_FAILURE_ENTRIES) {
      const oldestKey = loginFailures.keys().next().value;
      if (oldestKey !== undefined) loginFailures.delete(oldestKey);
    }
  }
}

export function clearLoginFailures(remoteAddress: string | null | undefined): void {
  loginFailures.delete(remoteAddress ?? "unknown");
}
