import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { isRecord } from "../core/validate.ts";
import { readDaemonInfo } from "../hub/registry.ts";
import { isDaemonHealthy } from "./daemon.ts";

const STEP_TIMEOUT = 10_000;
import { buildSelfSpawnArgs } from "../core/runtime_binary.ts";

export interface DeploymentCheckItem {
  label: string;
  ok: boolean;
  error?: string;
}

export interface DeploymentCheckResult {
  url: string;
  passed: boolean;
  checks: DeploymentCheckItem[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeUrl(raw: string, mapWildcard = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MangosteenError("invalid_input", "--url 必须是合法的 HTTP(S) Hub origin（不含路径、查询参数或凭据）");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new MangosteenError("invalid_input", "--url must be an HTTP(S) Hub origin without credentials, path, query, or fragment.");
  }
  if (mapWildcard) {
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    else if (url.hostname === "[::]") url.hostname = "[::1]";
  }
  return url.origin;
}

async function fetchText(base: string, resource: string, contentTypes: string[]): Promise<string> {
  const response = await fetch(`${base}${resource}`, {
    signal: AbortSignal.timeout(STEP_TIMEOUT),
    redirect: "error",
  });
  if (response.status !== 200) throw new Error(`GET ${resource}: expected 200, received ${response.status}.`);
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!contentTypes.includes(mime)) throw new Error(`GET ${resource}: unexpected Content-Type ${JSON.stringify(mime)}.`);
  const text = await response.text();
  if (!text.trim()) throw new Error(`GET ${resource}: empty response.`);
  return text;
}

async function checkWebSocket(base: string): Promise<void> {
  const url = new URL("/ws", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url) as WebSocket & { terminate(): void };
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket /ws open (10s).")), STEP_TIMEOUT);
  socket.onopen = () => resolve();
  socket.onerror = () => reject(new Error(`WebSocket connection failed: ${url}`));
  socket.onclose = (event) => reject(new Error(`WebSocket closed before opening (code ${event.code}).`));
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    socket.onopen = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, "deployment_check_complete");
    } finally {
      socket.terminate();
    }
  }
}

export async function runDeploymentCheck(options: {
  url?: string;
  root?: string;
  silent?: boolean;
} = {}): Promise<DeploymentCheckResult> {
  if (options.root && !path.isAbsolute(options.root)) {
    throw new MangosteenError("invalid_input", "--root must be an absolute path.");
  }
  const daemon = readDaemonInfo();
  if (!options.url && (!daemon || !(await isDaemonHealthy(daemon)))) {
    throw new MangosteenError(
      "execution_failed",
      "No healthy Hub daemon record in the current MANGOSTEEN_HUB_DIR. Supply --url or start the Hub explicitly; this check never starts it.",
    );
  }
  const base = options.url ? normalizeUrl(options.url, false) : normalizeUrl(daemon!.url, true);
  let matchesLocalDaemon = false;
  if (daemon) {
    try {
      matchesLocalDaemon = normalizeUrl(daemon.url, true) === normalizeUrl(base, true);
    } catch {
      /* ignore */
    }
  }

  const checks: DeploymentCheckItem[] = [];
  let passed = true;

  async function check(label: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
      checks.push({ label, ok: true });
      if (!options.silent) console.log(`PASS ${label}`);
    } catch (error) {
      passed = false;
      const errMsg = message(error);
      checks.push({ label, ok: false, error: errMsg });
      if (!options.silent) console.error(`FAIL ${label}: ${errMsg}`);
    }
  }

  if (!options.silent) console.log(`Checking Mangosteen v7 Hub at ${base}...`);
  await check("HTTP /api/health (v7)", async () => {
    const body: unknown = JSON.parse(await fetchText(base, "/api/health", ["application/json"]));
    if (!isRecord(body) || body.ok !== true || body.hubMode !== true || body.schemaVersion !== 7 || typeof body.serverPid !== "number" || body.serverPid <= 0) {
      throw new Error("Expected ok=true, hubMode=true, schemaVersion=7, and a positive integer serverPid.");
    }
    if (matchesLocalDaemon && body.serverPid !== daemon!.pid) {
      throw new Error(`Daemon PID mismatch: metadata ${daemon!.pid}, health ${body.serverPid}.`);
    }
  });
  await check("HTTP /api/hub/state", async () => {
    const body: unknown = JSON.parse(await fetchText(base, "/api/hub/state", ["application/json"]));
    if (!isRecord(body) || !Array.isArray(body.projects) || !Array.isArray(body.harnesses)) {
      throw new Error("Invalid /api/hub/state payload.");
    }
  });
  await check("HTTP / (real Web app)", async () => {
    const html = await fetchText(base, "/", ["text/html"]);
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    const links = html.match(/<link\b[^>]*>/gi) ?? [];
    if (
      !/\bid=["']app["']/i.test(html) ||
      !scripts.some((tag) => /\btype=["']module["']/i.test(tag) && /\bsrc=["']\/app\.js["']/i.test(tag)) ||
      !links.some((tag) => /\brel=["']stylesheet["']/i.test(tag) && /\bhref=["']\/styles\.css["']/i.test(tag))
    ) {
      throw new Error("HTML is missing app mount, module entry, or stylesheet.");
    }
  });
  await check("HTTP /app.js", async () => { await fetchText(base, "/app.js", ["application/javascript", "text/javascript"]); });
  await check("HTTP /styles.css", async () => { await fetchText(base, "/styles.css", ["text/css"]); });
  await check("WS /ws handshake", () => checkWebSocket(base));
  if (options.root) {
    await check(`CLI mgs tasks --json (${options.root})`, async () => {
      const selfSpawn = buildSelfSpawnArgs(["tasks", "--root", options.root!, "--json"]);
      const out = execFileSync(selfSpawn.cmd, selfSpawn.args, {
        encoding: "utf8",
        timeout: STEP_TIMEOUT,
      });
      const parsed: unknown = JSON.parse(out);
      if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
        throw new Error("mgs tasks --json did not return an items array.");
      }
    });
  }
  return { url: base, passed, checks };
}
