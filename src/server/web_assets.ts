import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSourceRevision } from "../core/revision.ts";
import { getEmbeddedWebAssets, type EmbeddedWebAssets } from "./embedded_web_assets.ts";

// 只公开界面、浏览器图标与 PWA Manifest 实际使用的素材；精确路径映射到 brand 下的固定文件名。
const BRAND_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/favicon.svg": { file: "favicon.svg", contentType: "image/svg+xml" },
  "/favicon.ico": { file: "favicon.ico", contentType: "image/x-icon" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", contentType: "image/png" },
  "/brand/symbol-compact.svg": { file: "symbol-compact.svg", contentType: "image/svg+xml" },
  "/brand/icon-192.png": { file: "icon-192.png", contentType: "image/png" },
  "/brand/icon-512.png": { file: "icon-512.png", contentType: "image/png" },
  "/brand/icon-maskable-512.png": { file: "icon-maskable-512.png", contentType: "image/png" },
};

const BRAND_CACHE_CONTROL = "public, max-age=86400";

type AssetRepresentation = {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
};

type WebAsset = {
  raw: Uint8Array<ArrayBuffer>;
  identity?: AssetRepresentation;
  gzip?: AssetRepresentation;
};

type WebBundle = {
  html: string;
  css: WebAsset;
  js: WebAsset;
  manifest: WebAsset | null;
  swJs: WebAsset | null;
  chunks: Map<string, WebAsset>;
};

export interface WebAssets {
  reloadWebBundle(opts?: { manual?: boolean; broadcast?: boolean }): Promise<{ reloaded: boolean }>;
  fetch(req: Request, url: URL): Promise<Response>;
}

function makeRepresentation(body: Uint8Array<ArrayBuffer>): AssetRepresentation {
  return {
    body,
    etag: `"${createHash("sha256").update(body).digest("hex")}"`,
  };
}

function prepareWebAsset(text: string): WebAsset {
  const raw = new TextEncoder().encode(text);
  return { raw, identity: makeRepresentation(raw), gzip: makeRepresentation(Bun.gzipSync(raw)) };
}

function prepareLazyWebAsset(raw: Uint8Array<ArrayBuffer>): WebAsset {
  return { raw };
}

function resolveRepresentation(asset: WebAsset, encoding: "identity" | "gzip"): AssetRepresentation {
  if (encoding === "identity") {
    if (!asset.identity) asset.identity = makeRepresentation(asset.raw);
    return asset.identity;
  }
  if (!asset.gzip) asset.gzip = makeRepresentation(Bun.gzipSync(asset.raw));
  return asset.gzip;
}

function selectEncoding(header: string | null): "identity" | "gzip" | null {
  if (!header) return "identity";
  const qualities = new Map<string, number>();
  for (const entry of header.split(",")) {
    const [encoding, ...params] = entry.trim().toLowerCase().split(";");
    let quality = 1;
    for (const param of params) {
      const [name, value] = param.trim().split("=");
      if (name?.trim() === "q") {
        const parsed = Number(value?.trim());
        quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    qualities.set(encoding!.trim(), quality);
  }
  const wildcard = qualities.get("*");
  const gzip = qualities.get("gzip") ?? wildcard ?? 0;
  const identity = qualities.get("identity") ?? (wildcard === 0 ? 0 : 1);
  if (gzip > 0 && gzip >= identity) return "gzip";
  return identity > 0 ? "identity" : null;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((value) => {
    const tag = value.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

function serveWebAsset(
  req: Request,
  asset: WebAsset,
  contentType: string,
  cacheControl = "no-cache",
  extraHeaders?: Record<string, string>,
): Response {
  const encoding = selectEncoding(req.headers.get("Accept-Encoding"));
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    Vary: "Accept-Encoding",
    ...extraHeaders,
  });
  if (!encoding) return new Response(null, { status: 406, headers });
  const representation = resolveRepresentation(asset, encoding);
  headers.set("ETag", representation.etag);
  if (encoding === "gzip") headers.set("Content-Encoding", "gzip");
  const method = req.method.toUpperCase();
  if ((method === "GET" || method === "HEAD") && matchesIfNoneMatch(req.headers.get("If-None-Match"), representation.etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(representation.body.byteLength));
  return new Response(method === "HEAD" ? null : representation.body, { headers });
}

function serveBrandBytes(
  req: Request,
  representation: AssetRepresentation,
  contentType: string,
): Response {
  const method = req.method.toUpperCase();
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": BRAND_CACHE_CONTROL,
    ETag: representation.etag,
  });
  if ((method === "GET" || method === "HEAD") && matchesIfNoneMatch(req.headers.get("If-None-Match"), representation.etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(representation.body.byteLength));
  return new Response(method === "HEAD" ? null : representation.body, { headers });
}

// Fast recursive mtime+size signature for dev-mode rebuild deduplication (avoids 3x rebuild per page load).
function computeWebDirSignature(webDir: string): string {
  const parts: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const st = fs.lstatSync(full);
          parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
        } catch {
          // ignore transient files
        }
      }
    }
  };
  walk(webDir, "");
  parts.sort();
  return parts.join("|");
}

// Bun 1.3.14 在同进程重复 Bun.build 且相关模块已被运行时加载时会抛出 EBADF/EISDIR，
// 因此非开发模式下同一 webDir 的初始构建结果在进程内共享；开发模式与显式 reload 仍每次重新构建。
const initialWebBundles = new Map<string, Promise<WebBundle | null>>();

async function buildWebBundle(webDir: string, isDevWeb: boolean): Promise<WebBundle | null> {
  const htmlPath = path.join(webDir, "index.html");
  const cssPath = path.join(webDir, "styles.css");
  const entryTsx = path.join(webDir, "app.tsx");
  const entryTs = fs.existsSync(entryTsx) ? entryTsx : path.join(webDir, "app.ts");
  if (!fs.existsSync(htmlPath) || !fs.existsSync(entryTs)) return null;

  const html = fs.readFileSync(htmlPath, "utf8");
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes('@import "tailwindcss"') || css.includes("@import 'tailwindcss'")) {
    const { compile, optimize } = await import("@tailwindcss/node");
    const { Scanner } = await import("@tailwindcss/oxide");
    const scanner = new Scanner({ sources: [{ base: webDir, pattern: "**/*", negated: false }] });
    const candidates = scanner.scan();
    const compiler = await compile(css, { base: webDir, onDependency() {} });
    css = compiler.build(candidates);
    if (!isDevWeb) {
      try {
        css = optimize(css, { minify: true }).code;
      } catch {
        // Keep unminified Tailwind output if optimizer fails on unusual syntax.
      }
    }
  } else if (!isDevWeb && css.trim().length > 0) {
    try {
      const { optimize } = await import("@tailwindcss/node");
      css = optimize(css, { minify: true }).code;
    } catch {
      // Keep original CSS on non-Tailwind test fixtures if optimizer fails.
    }
  }
  const buildCommit = readSourceRevision()?.slice(0, 12) ?? "";
  const buildTime = new Date().toISOString();
  const sharedDefine = {
    "process.env.NODE_ENV": JSON.stringify(isDevWeb ? "development" : "production"),
    __MANGOSTEEN_BUILD_COMMIT__: JSON.stringify(buildCommit),
    __MANGOSTEEN_BUILD_TIME__: JSON.stringify(buildTime),
    __MANGOSTEEN_DEV_WEB__: JSON.stringify(isDevWeb),
  };
  const build = await Bun.build({
    entrypoints: [entryTs],
    target: "browser",
    format: "esm",
    minify: !isDevWeb,
    splitting: true,
    publicPath: "/",
    naming: {
      entry: "app.js",
      chunk: "chunks/[name]-[hash].js",
    },
    define: sharedDefine,
  });
  if (!build.success || build.outputs.length === 0) {
    const msgs = build.logs.map((l) => l.message).join("; ");
    throw new Error(`构建前端 Web UI 失败: ${msgs}`);
  }
  let entryJs = "";
  const chunks = new Map<string, WebAsset>();
  for (const output of build.outputs) {
    const normalized = output.path.replace(/^\.\//, "").replace(/^\/+/, "");
    if (output.kind === "entry-point" || normalized === "app.js") {
      entryJs = await output.text();
    } else {
      const bytes = new Uint8Array(await output.arrayBuffer());
      chunks.set(`/${normalized}`, prepareLazyWebAsset(bytes));
    }
  }
  if (!entryJs) {
    entryJs = await build.outputs[0]!.text();
  }

  const manifestPath = path.join(webDir, "manifest.webmanifest");
  const manifest = fs.existsSync(manifestPath)
    ? prepareWebAsset(fs.readFileSync(manifestPath, "utf8"))
    : null;

  const swPath = path.join(webDir, "sw.ts");
  let swJs: WebAsset | null = null;
  if (fs.existsSync(swPath)) {
    const swBuild = await Bun.build({
      entrypoints: [swPath],
      target: "browser",
      format: "iife",
      minify: !isDevWeb,
      splitting: false,
      define: sharedDefine,
    });
    if (!swBuild.success || swBuild.outputs.length === 0) {
      const msgs = swBuild.logs.map((l) => l.message).join("; ");
      throw new Error(`构建 Service Worker 失败: ${msgs}`);
    }
    swJs = prepareWebAsset(await swBuild.outputs[0]!.text());
  }

  return { html, css: prepareWebAsset(css), js: prepareWebAsset(entryJs), manifest, swJs, chunks };
}

function decodeBase64Bytes(b64: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(b64, "base64");
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
}

function bundleFromEmbedded(embedded: EmbeddedWebAssets): WebBundle {
  const chunks = new Map<string, WebAsset>();
  for (const [route, b64] of Object.entries(embedded.chunks)) {
    chunks.set(route, prepareLazyWebAsset(decodeBase64Bytes(b64)));
  }
  return {
    html: embedded.html,
    css: prepareWebAsset(embedded.css),
    js: prepareWebAsset(embedded.js),
    manifest: embedded.manifest ? prepareWebAsset(embedded.manifest) : null,
    swJs: embedded.swJs ? prepareWebAsset(embedded.swJs) : null,
    chunks,
  };
}

export async function createWebAssets(
  webDir: string,
  isDevWeb: boolean,
  broadcastUi: (event: Record<string, unknown>) => void,
): Promise<WebAssets> {
  const embedded = !isDevWeb ? getEmbeddedWebAssets() : null;
  let cachedWeb: WebBundle | null;
  let cachedDevSig = isDevWeb ? computeWebDirSignature(webDir) : "";
  let inFlightDevBuild: Promise<WebBundle | null> | null = null;
  const brandCache = new Map<string, { sig: string; rep: AssetRepresentation }>();
  const embeddedBrandCache = new Map<string, AssetRepresentation>();

  if (embedded) {
    cachedWeb = bundleFromEmbedded(embedded);
  } else if (isDevWeb) {
    cachedWeb = await buildWebBundle(webDir, isDevWeb);
  } else {
    let initial = initialWebBundles.get(webDir);
    if (!initial) {
      initial = buildWebBundle(webDir, isDevWeb).catch((err) => {
        initialWebBundles.delete(webDir);
        throw err;
      });
      initialWebBundles.set(webDir, initial);
    }
    cachedWeb = await initial;
  }

  const ensureDevBundleFresh = async (): Promise<WebBundle | null> => {
    const sig = computeWebDirSignature(webDir);
    if (sig === cachedDevSig && cachedWeb !== undefined) {
      return cachedWeb;
    }
    if (!inFlightDevBuild) {
      const targetSig = sig;
      inFlightDevBuild = buildWebBundle(webDir, true)
        .then((built) => {
          cachedWeb = built;
          cachedDevSig = targetSig;
          return built;
        })
        .finally(() => {
          inFlightDevBuild = null;
        });
    }
    return inFlightDevBuild;
  };

  const reloadWebBundle = async (opts?: {
    manual?: boolean;
    broadcast?: boolean;
  }): Promise<{ reloaded: boolean }> => {
    if (embedded) {
      return { reloaded: false };
    }
    const nextSig = isDevWeb ? computeWebDirSignature(webDir) : "";
    const rebuilt = await buildWebBundle(webDir, isDevWeb);
    if (!rebuilt) return { reloaded: false };
    cachedWeb = rebuilt;
    if (isDevWeb) cachedDevSig = nextSig;
    if (!isDevWeb) initialWebBundles.set(webDir, Promise.resolve(rebuilt));
    if (opts?.broadcast !== false) {
      broadcastUi({ type: "mangosteen.reload_ui", manual: opts?.manual === true, at: Date.now() });
    }
    return { reloaded: true };
  };

  let cachedXtermCss: WebAsset | null | undefined;
  const loadXtermCss = (): WebAsset | null => {
    if (cachedXtermCss !== undefined) return cachedXtermCss;
    if (embedded?.xtermCss) {
      cachedXtermCss = prepareWebAsset(embedded.xtermCss);
      return cachedXtermCss;
    }
    const candidates = [
      path.resolve(webDir, "../../node_modules/@xterm/xterm/css/xterm.css"),
      path.resolve(process.cwd(), "node_modules/@xterm/xterm/css/xterm.css"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        cachedXtermCss = prepareWebAsset(fs.readFileSync(candidate, "utf8"));
        return cachedXtermCss;
      }
    }
    cachedXtermCss = null;
    return null;
  };

  let cachedMermaidJs: WebAsset | null | undefined;
  const loadMermaidJs = (): WebAsset | null => {
    if (cachedMermaidJs !== undefined) return cachedMermaidJs;
    if (embedded?.mermaidJs) {
      cachedMermaidJs = prepareLazyWebAsset(decodeBase64Bytes(embedded.mermaidJs));
      return cachedMermaidJs;
    }
    const candidates = [
      path.resolve(webDir, "../../node_modules/mermaid/dist/mermaid.min.js"),
      path.resolve(process.cwd(), "node_modules/mermaid/dist/mermaid.min.js"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const buf = fs.readFileSync(candidate);
        const bytes = new Uint8Array(buf.byteLength);
        bytes.set(buf);
        cachedMermaidJs = prepareLazyWebAsset(bytes);
        return cachedMermaidJs;
      }
    }
    cachedMermaidJs = null;
    return null;
  };

  let cachedChartJs: WebAsset | null | undefined;
  const loadChartJs = (): WebAsset | null => {
    if (cachedChartJs !== undefined) return cachedChartJs;
    if (embedded?.chartJs) {
      cachedChartJs = prepareLazyWebAsset(decodeBase64Bytes(embedded.chartJs));
      return cachedChartJs;
    }
    const candidates = [
      path.resolve(webDir, "../../node_modules/chart.js/dist/chart.umd.min.js"),
      path.resolve(process.cwd(), "node_modules/chart.js/dist/chart.umd.min.js"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const buf = fs.readFileSync(candidate);
        const bytes = new Uint8Array(buf.byteLength);
        bytes.set(buf);
        cachedChartJs = prepareLazyWebAsset(bytes);
        return cachedChartJs;
      }
    }
    cachedChartJs = null;
    return null;
  };

  return {
    reloadWebBundle,
    async fetch(req: Request, url: URL): Promise<Response> {
      const brandAsset = BRAND_ASSETS[url.pathname];
      if (brandAsset) {
        const method = req.method.toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
          });
        }
        if (embedded?.brand[url.pathname]) {
          let rep = embeddedBrandCache.get(url.pathname);
          if (!rep) {
            rep = makeRepresentation(decodeBase64Bytes(embedded.brand[url.pathname]!));
            embeddedBrandCache.set(url.pathname, rep);
          }
          return serveBrandBytes(req, rep, brandAsset.contentType);
        }
        const brandPath = path.join(webDir, "brand", brandAsset.file);
        let rep: AssetRepresentation;
        try {
          const st = fs.statSync(brandPath);
          const sig = `${st.mtimeMs}:${st.size}`;
          const hit = brandCache.get(brandPath);
          if (hit && hit.sig === sig) {
            rep = hit.rep;
          } else {
            const file = fs.readFileSync(brandPath);
            const body = new Uint8Array(new ArrayBuffer(file.byteLength));
            body.set(file);
            rep = makeRepresentation(body);
            brandCache.set(brandPath, { sig, rep });
          }
        } catch {
          brandCache.delete(brandPath);
          return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        return serveBrandBytes(req, rep, brandAsset.contentType);
      }

      if (isDevWeb) {
        cachedWeb = await ensureDevBundleFresh();
      }

      if (!cachedWeb) {
        const html = "<!doctype html><html><meta charset='utf-8'><title>Mangosteen</title><body><h1>Mangosteen Core Running</h1><p>Web UI assets not built yet.</p></body></html>";
        return new Response(req.method === "HEAD" ? null : html, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }

      if (url.pathname === "/manifest.webmanifest") {
        if (!cachedWeb.manifest) {
          return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        return serveWebAsset(req, cachedWeb.manifest, "application/manifest+json; charset=utf-8", "no-cache");
      }
      if (url.pathname === "/sw.js") {
        if (!cachedWeb.swJs) {
          return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        return serveWebAsset(
          req,
          cachedWeb.swJs,
          "application/javascript; charset=utf-8",
          "no-cache",
          { "Service-Worker-Allowed": "/" },
        );
      }
      if (url.pathname === "/styles.css") {
        return serveWebAsset(req, cachedWeb.css, "text/css; charset=utf-8");
      }
      if (url.pathname === "/xterm.css") {
        const xtermAsset = loadXtermCss();
        if (!xtermAsset) return new Response("Not Found", { status: 404 });
        return serveWebAsset(req, xtermAsset, "text/css; charset=utf-8", "public, max-age=86400");
      }
      if (url.pathname === "/vendor/mermaid.min.js") {
        const mermaidAsset = loadMermaidJs();
        if (!mermaidAsset) return new Response("Not Found", { status: 404 });
        return serveWebAsset(req, mermaidAsset, "application/javascript; charset=utf-8", "public, max-age=86400");
      }
      if (url.pathname === "/vendor/chart.umd.min.js") {
        const chartAsset = loadChartJs();
        if (!chartAsset) return new Response("Not Found", { status: 404 });
        return serveWebAsset(req, chartAsset, "application/javascript; charset=utf-8", "public, max-age=86400");
      }
      if (url.pathname === "/app.js") {
        return serveWebAsset(req, cachedWeb.js, "application/javascript; charset=utf-8");
      }
      const chunkAsset = cachedWeb.chunks.get(url.pathname);
      if (chunkAsset) {
        const contentType = url.pathname.endsWith(".css")
          ? "text/css; charset=utf-8"
          : "application/javascript; charset=utf-8";
        return serveWebAsset(
          req,
          chunkAsset,
          contentType,
          "public, max-age=31536000, immutable",
        );
      }
      return new Response(req.method === "HEAD" ? null : cachedWeb.html, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    },
  };
}
