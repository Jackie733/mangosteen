import * as fs from "node:fs";
import * as path from "node:path";
import { compile, optimize } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";

const ROOT = path.resolve(import.meta.dir, "..");
const WEB_DIR = path.join(ROOT, "src", "web");
const WEB_COMPONENTS_DIR = path.join(WEB_DIR, "components");
const DESKTOP_UI_DIR = path.join(ROOT, "src", "desktop-ui");
const OUT_DIR = path.join(ROOT, "apps", "desktop", "dist");

const isDev = process.argv.includes("--dev") || process.env.MANGOSTEEN_DEV_WEB === "1";

const PRE_PAINT_THEME_SCRIPT = `(() => {
  try {
    const raw = localStorage.getItem("mgs.theme");
    const mode = raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
    const resolved =
      mode === "system"
        ? matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : mode;
    const root = document.documentElement;
    root.setAttribute("data-theme", resolved);
    root.setAttribute("data-theme-mode", mode);
    if (resolved === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
    const meta = document.getElementById("mgs-theme-color");
    if (meta) meta.setAttribute("content", resolved === "dark" ? "#141418" : "#ffffff");
  } catch {}
})();`;

function createHtmlShell(options: {
  title: string;
  scriptFile: string;
  surfaceClass: string;
  bodySurfaceVar: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="theme-color" id="mgs-theme-color" content="#ffffff" />
    <title>${options.title}</title>
    <script>${PRE_PAINT_THEME_SCRIPT}</script>
    <style>
      html, body, #app { height: 100%; margin: 0; padding: 0; overflow: hidden; }
      html, body { background: var(${options.bodySurfaceVar}, #f3f2f5); }
      html[data-theme="dark"], html[data-theme="dark"] body { background: var(${options.bodySurfaceVar}, #0c0c0f); }
    </style>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body class="${options.surfaceClass}">
    <div id="app"></div>
    <script type="module" src="./${options.scriptFile}"></script>
  </body>
</html>
`;
}

export async function buildDesktopUi(opts?: { dev?: boolean }): Promise<void> {
  const devMode = opts?.dev ?? isDev;
  const startedAt = Date.now();

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 1. Compile shared Tailwind v4 design system (src/web/styles.css)
  // scanning BOTH src/desktop-ui and src/web/components for complete utility coverage.
  const stylesEntryPath = path.join(WEB_DIR, "styles.css");
  const rawCss = fs.readFileSync(stylesEntryPath, "utf8");
  const scanner = new Scanner({
    sources: [
      { base: DESKTOP_UI_DIR, pattern: "**/*", negated: false },
      { base: WEB_COMPONENTS_DIR, pattern: "**/*", negated: false },
    ],
  });
  const candidates = scanner.scan();
  const compiler = await compile(rawCss, { base: WEB_DIR, onDependency() {} });
  let css = compiler.build(candidates);
  if (!devMode) {
    try {
      css = optimize(css, { minify: true }).code;
    } catch {
      // Keep unminified Tailwind output if optimizer fails on unusual syntax.
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, "styles.css"), css, "utf8");

  // 2. Bundle the 3 React 19 ESM entrypoints with flat relative chunks so both
  // macOS (`tauri://localhost/`) and Windows (`http://tauri.localhost/`) resolve cleanly.
  const entrypoints = [
    path.join(DESKTOP_UI_DIR, "index.tsx"),
    path.join(DESKTOP_UI_DIR, "quickbar.tsx"),
    path.join(DESKTOP_UI_DIR, "tray.tsx"),
  ];
  const build = await Bun.build({
    entrypoints,
    outdir: OUT_DIR,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: !devMode,
    publicPath: "./",
    naming: {
      entry: "[name].js",
      chunk: "chunk-[name]-[hash].js",
      asset: "asset-[name]-[hash].[ext]",
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify(devMode ? "development" : "production"),
    },
  });

  if (!build.success) {
    const details = build.logs.map((log) => log.message).join("\n");
    throw new Error(`Failed to build desktop UI:\n${details}`);
  }

  // 3. Emit HTML shells for main window, quickbar, and tray popover.
  fs.writeFileSync(
    path.join(OUT_DIR, "index.html"),
    createHtmlShell({
      title: "Mangosteen",
      scriptFile: "index.js",
      surfaceClass: "bg-[var(--surface-navigator)] text-foreground antialiased",
      bodySurfaceVar: "--surface-navigator",
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(OUT_DIR, "quickbar.html"),
    createHtmlShell({
      title: "Mangosteen Quick Bar",
      scriptFile: "quickbar.js",
      surfaceClass: "bg-[var(--surface-floating)] text-foreground antialiased",
      bodySurfaceVar: "--surface-floating",
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(OUT_DIR, "tray.html"),
    createHtmlShell({
      title: "Mangosteen Tray",
      scriptFile: "tray.js",
      surfaceClass: "bg-[var(--surface-floating)] text-foreground antialiased",
      bodySurfaceVar: "--surface-floating",
    }),
    "utf8",
  );

  const elapsed = Date.now() - startedAt;
  const outputs = fs.readdirSync(OUT_DIR).sort();
  console.log(
    `[desktop-ui] Built ${outputs.length} assets into ${path.relative(ROOT, OUT_DIR)} in ${elapsed}ms (${devMode ? "dev" : "prod"})`,
  );
}

if (import.meta.main) {
  await buildDesktopUi();
}
