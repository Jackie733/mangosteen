import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { hubBindUrl } from "../core/net.ts";
import { issueSessionToken } from "../server/auth.ts";

export function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith("127.");
  if (isIP(address) === 6) {
    const canonical = new URL(hubBindUrl(address, 80)).hostname;
    return canonical === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:/.test(canonical);
  }
  return false;
}

export async function resolveHubBindAddress(host: string): Promise<string> {
  const hostname = new URL(hubBindUrl(host, 80)).hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) return hostname;
  return (await lookup(hostname)).address;
}

async function resolveLocalHubUrl(host: string, port: number, pathname: string, label: string): Promise<URL> {
  let address = await resolveHubBindAddress(host);
  if (address === "0.0.0.0") address = "127.0.0.1";
  else if (address === "::") address = "::1";
  if (!isLoopbackAddress(address)) {
    const expected = new URL(hubBindUrl(address, 80)).hostname;
    const local = Object.values(networkInterfaces()).some((interfaces) =>
      interfaces?.some(({ address: candidate }) => new URL(hubBindUrl(candidate, 80)).hostname === expected),
    );
    if (!local) throw new Error("Hub bind address does not resolve to a local interface");
  }
  const base = hubBindUrl(address, port);
  const url = new URL(pathname, base);
  if (url.origin !== new URL(base).origin) throw new Error(`${label} must use the local origin`);
  return url;
}

async function sendLocalHubRequest(
  url: URL,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  hubDir: string,
  payload: string | undefined,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  // No proxy, redirect, or second DNS lookup may receive the session token.
  const sendOnce = (token?: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string; mangosteenAuth: boolean }>();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }
    const req = httpRequest(url, { method, agent: false, signal, headers }, (response) => {
      const status = response.statusCode ?? 0;
      const mangosteenAuth = response.headers["x-mangosteen-auth"] === "session";
      response.setEncoding("utf8");
      const chunks: string[] = [];
      response.on("data", (chunk: string) => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => resolve({ status, body: chunks.join(""), mangosteenAuth }));
    });
    req.once("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
    return promise;
  };

  let result = await sendOnce();
  if (result.status === 401 && result.mangosteenAuth) result = await sendOnce(issueSessionToken(hubDir));
  return { status: result.status, body: result.body };
}

export async function getLocalHubJson(host: string, port: number, pathname: string, hubDir: string, signal: AbortSignal): Promise<unknown> {
  const url = await resolveLocalHubUrl(host, port, pathname, "Hub probe");
  const result = await sendLocalHubRequest(url, "GET", hubDir, undefined, signal);
  if (result.status !== 200) throw new Error(`GET ${url.pathname} returned HTTP ${result.status}`);
  try {
    return JSON.parse(result.body) as unknown;
  } catch {
    throw new Error(`GET ${url.pathname} returned invalid JSON`);
  }
}

export async function requestLocalHubJson<T = unknown>(
  host: string,
  port: number,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  pathname: string,
  hubDir: string,
  body: unknown | undefined,
  signal: AbortSignal,
): Promise<T> {
  const url = await resolveLocalHubUrl(host, port, pathname, "Hub request");
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const result = await sendLocalHubRequest(url, method, hubDir, payload, signal);
  let parsed: unknown = null;
  if (result.body) {
    try {
      parsed = JSON.parse(result.body);
    } catch {
      parsed = null;
    }
  }
  if (result.status < 200 || result.status >= 300) {
    const msg =
      (parsed as { error?: { message?: string } } | null)?.error?.message ||
      `${method} ${url.pathname} returned HTTP ${result.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}
