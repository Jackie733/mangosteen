#!/usr/bin/env bun
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSourceRevision } from "../src/core/revision.ts";
import { HUB_PROTOCOL_VERSION, resolveReleaseTargetName } from "../src/core/runtime_binary.ts";
import type { EmbeddedWebAssets } from "../src/server/embedded_web_assets.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const WEB_DIR = path.join(REPO_ROOT, "src/web");
const BUILD_DIR = path.join(REPO_ROOT, ".build");
const DIST_DIR = path.join(REPO_ROOT, "dist");

const BRAND_FILES: Record<string, string> = {
  "/favicon.svg": "favicon.svg",
  "/favicon.ico": "favicon.ico",
  "/apple-touch-icon.png": "apple-touch-icon.png",
  "/brand/symbol-compact.svg": "symbol-compact.svg",
  "/brand/icon-192.png": "icon-192.png",
  "/brand/icon-512.png": "icon-512.png",
  "/brand/icon-maskable-512.png": "icon-maskable-512.png",
};

interface BuildCliOptions {
  target?: string;
  outfile?: string;
  version?: string;
  manifestOnly?: boolean;
  repo?: string;
  tag?: string;
}

function parseArgs(argv: string[]): BuildCliOptions {
  const opts: BuildCliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--outfile") opts.outfile = argv[++i];
    else if (arg === "--version") opts.version = argv[++i];
    else if (arg === "--manifest-only") opts.manifestOnly = true;
    else if (arg === "--repo") opts.repo = argv[++i];
    else if (arg === "--tag") opts.tag = argv[++i];
  }
  return opts;
}

function readPackageVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
  return pkg.version?.trim() || "1.1.0";
}

async function buildEmbeddedWebAssets(version: string, commit: string, buildTime: string): Promise<EmbeddedWebAssets> {
  const htmlPath = path.join(WEB_DIR, "index.html");
  const cssPath = path.join(WEB_DIR, "styles.css");
  const entryTsx = path.join(WEB_DIR, "app.tsx");

  const html = fs.readFileSync(htmlPath, "utf8");
  let css = fs.readFileSync(cssPath, "utf8");

  if (css.includes('@import "tailwindcss"') || css.includes("@import 'tailwindcss'")) {
    const { compile, optimize } = await import("@tailwindcss/node");
    const { Scanner } = await import("@tailwindcss/oxide");
    const scanner = new Scanner({ sources: [{ base: WEB_DIR, pattern: "**/*", negated: false }] });
    const candidates = scanner.scan();
    const compiler = await compile(css, { base: WEB_DIR, onDependency() {} });
    css = compiler.build(candidates);
    try {
      css = optimize(css, { minify: true }).code;
    } catch {
      // Keep unminified Tailwind output if optimizer fails.
    }
  }

  const sharedDefine = {
    "process.env.NODE_ENV": JSON.stringify("production"),
    __MANGOSTEEN_BUILD_COMMIT__: JSON.stringify(commit),
    __MANGOSTEEN_BUILD_TIME__: JSON.stringify(buildTime),
    __MANGOSTEEN_DEV_WEB__: JSON.stringify(false),
  };

  const build = await Bun.build({
    entrypoints: [entryTsx],
    target: "browser",
    format: "esm",
    minify: true,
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
  const chunks: Record<string, string> = {};
  for (const output of build.outputs) {
    const normalized = output.path.replace(/^\.\//, "").replace(/^\/+/, "");
    if (output.kind === "entry-point" || normalized === "app.js") {
      entryJs = await output.text();
    } else {
      const buf = Buffer.from(await output.arrayBuffer());
      chunks[`/${normalized}`] = buf.toString("base64");
    }
  }

  const manifestPath = path.join(WEB_DIR, "manifest.webmanifest");
  const manifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : undefined;

  const swPath = path.join(WEB_DIR, "sw.ts");
  let swJs: string | undefined;
  if (fs.existsSync(swPath)) {
    const swBuild = await Bun.build({
      entrypoints: [swPath],
      target: "browser",
      format: "iife",
      minify: true,
      splitting: false,
      define: sharedDefine,
    });
    if (!swBuild.success || swBuild.outputs.length === 0) {
      const msgs = swBuild.logs.map((l) => l.message).join("; ");
      throw new Error(`构建 Service Worker 失败: ${msgs}`);
    }
    swJs = await swBuild.outputs[0]!.text();
  }

  const brand: Record<string, string> = {};
  for (const [route, fileName] of Object.entries(BRAND_FILES)) {
    const fullPath = path.join(WEB_DIR, "brand", fileName);
    if (fs.existsSync(fullPath)) {
      brand[route] = fs.readFileSync(fullPath).toString("base64");
    }
  }

  const xtermCssPath = path.join(REPO_ROOT, "node_modules/@xterm/xterm/css/xterm.css");
  const xtermCss = fs.existsSync(xtermCssPath) ? fs.readFileSync(xtermCssPath, "utf8") : undefined;

  const mermaidPath = path.join(REPO_ROOT, "node_modules/mermaid/dist/mermaid.min.js");
  const mermaidJs = fs.existsSync(mermaidPath) ? fs.readFileSync(mermaidPath).toString("base64") : undefined;

  const chartPath = path.join(REPO_ROOT, "node_modules/chart.js/dist/chart.umd.min.js");
  const chartJs = fs.existsSync(chartPath) ? fs.readFileSync(chartPath).toString("base64") : undefined;

  return {
    version,
    commit,
    buildTime,
    html,
    css,
    js: entryJs,
    ...(manifest ? { manifest } : {}),
    ...(swJs ? { swJs } : {}),
    chunks,
    brand,
    ...(xtermCss ? { xtermCss } : {}),
    ...(mermaidJs ? { mermaidJs } : {}),
    ...(chartJs ? { chartJs } : {}),
  };
}

function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function writeManifest(opts: { version: string; commit: string; buildTime: string; repo?: string; tag?: string }): void {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const binaries: Record<string, { file: string; sha256: string; size: number; url?: string }> = {};
  const entries = fs.readdirSync(DIST_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("mgs-")) continue;
    const full = path.join(DIST_DIR, entry.name);
    const stat = fs.statSync(full);
    const key = entry.name.replace(/^mgs-/, "");
    const url =
      opts.repo && opts.tag
        ? `https://github.com/${opts.repo}/releases/download/${opts.tag}/${entry.name}`
        : undefined;
    binaries[key] = {
      file: entry.name,
      sha256: sha256File(full),
      size: stat.size,
      ...(url ? { url } : {}),
    };
  }
  const manifest = {
    schemaVersion: 1,
    version: opts.version,
    commit: opts.commit,
    buildTime: opts.buildTime,
    protocolVersion: HUB_PROTOCOL_VERSION,
    binaries,
  };
  const outPath = path.join(DIST_DIR, "manifest.json");
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Wrote manifest: ${outPath} (${Object.keys(binaries).length} binaries)`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const version = opts.version?.trim() || readPackageVersion();
  const commit = readSourceRevision()?.slice(0, 12) ?? "";
  const buildTime = new Date().toISOString();

  if (opts.manifestOnly) {
    writeManifest({ version, commit, buildTime, repo: opts.repo, tag: opts.tag });
    return;
  }

  console.log(`Building embedded Web UI assets (v${version}, commit ${commit || "unknown"})...`);
  const embedded = await buildEmbeddedWebAssets(version, commit, buildTime);

  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const assetsJsonPath = path.join(BUILD_DIR, "embedded-web-assets.json");
  fs.writeFileSync(assetsJsonPath, JSON.stringify(embedded), "utf8");

  const entryPath = path.join(BUILD_DIR, "mgs-binary-entry.ts");
  fs.writeFileSync(
    entryPath,
    [
      'import embeddedAssets from "./embedded-web-assets.json";',
      'import { registerEmbeddedWebAssets } from "../src/server/embedded_web_assets.ts";',
      'import { runCli } from "../src/cli/index.ts";',
      'process.env.MANGOSTEEN_INSTALL_MODE = "binary";',
      "registerEmbeddedWebAssets(embeddedAssets);",
      "const code = await runCli(process.argv.slice(2));",
      "process.exit(code);",
      "",
    ].join("\n"),
    "utf8",
  );

  const defaultName = resolveReleaseTargetName() ?? `mgs-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
  const outfile = opts.outfile ? path.resolve(opts.outfile) : path.join(DIST_DIR, defaultName);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });

  const compileArgs = [
    process.execPath,
    "build",
    "--compile",
    "--minify",
    entryPath,
    "--outfile",
    outfile,
  ];
  if (opts.target) {
    compileArgs.push("--target", opts.target);
  }

  console.log(`Compiling standalone binary -> ${outfile} ...`);
  const proc = Bun.spawnSync(compileArgs, {
    cwd: REPO_ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`bun build --compile failed with exit code ${proc.exitCode}`);
  }

  if (process.platform !== "win32") {
    fs.chmodSync(outfile, 0o755);
  }
  const sizeMb = (fs.statSync(outfile).size / (1024 * 1024)).toFixed(1);
  console.log(`Compiled standalone binary: ${outfile} (${sizeMb} MiB)`);
  if (!opts.outfile) {
    writeManifest({ version, commit, buildTime, repo: opts.repo, tag: opts.tag });
  }
}

await main();
