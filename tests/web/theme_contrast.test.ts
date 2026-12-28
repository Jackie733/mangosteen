import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyResolvedThemeToDom } from "../../src/web/lib/theme.ts";
import {
  PLUM_PALETTES,
  PLUM_THEME_SEEDS,
  THEME_COLOR_META,
  Z_INDEX_LADDER,
  chromaOf,
  compositeOver,
  contrastRatio,
  parseColor,
  relativeLuminance,
  type PlumThemeMode,
  type StatusRoleName,
  type SurfaceTier,
} from "../../src/web/lib/themeRoles.ts";

const WEB_DIR = path.resolve(import.meta.dir, "../../src/web");
const STYLES_DIR = path.join(WEB_DIR, "styles");
const SURFACE_TIERS: SurfaceTier[] = ["navigator", "paper", "raised", "sunken", "floating"];
const STATUS_ROLES: StatusRoleName[] = ["info", "success", "warning", "danger"];

function extractCssBlock(css: string, selectorPattern: RegExp): string {
  const match = css.match(selectorPattern);
  expect(match, `Expected CSS block matching ${selectorPattern}`).not.toBeNull();
  return match![1]!;
}

function readCssVar(block: string, varName: string): string {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
  expect(match, `Expected CSS variable ${varName}`).not.toBeNull();
  return match![1]!.trim();
}

describe("Plum Light & Plum Dark OKLab WCAG AA token verification", () => {
  test("exports only Plum Light and Plum Dark palettes with matching theme-color meta", () => {
    expect(Object.keys(PLUM_PALETTES).sort()).toEqual(["dark", "light"]);
    expect(THEME_COLOR_META).toEqual({
      light: "#ffffff",
      dark: "#141418",
    });
    expect(PLUM_PALETTES.light.themeColorMeta).toBe(PLUM_PALETTES.light.surfaces.paper);
    expect(PLUM_PALETTES.dark.themeColorMeta).toBe(PLUM_PALETTES.dark.surfaces.paper);
  });

  test("WCAG luminance and contrast helpers match reference values", () => {
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 6);
    expect(relativeLuminance("#ffffff")).toBeCloseTo(1, 6);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });

  for (const mode of ["light", "dark"] as PlumThemeMode[]) {
    test(`Plum ${mode}: primary/secondary/tertiary text & brand meet WCAG AA (>= 4.5:1) on all surfaces + hover/selected`, () => {
      const palette = PLUM_PALETTES[mode];
      const surfaces = Object.entries(palette.interactiveSurfaces);
      expect(surfaces.length).toBe(SURFACE_TIERS.length * 3);

      for (const [surfaceName, bgHex] of surfaces) {
        expect(
          contrastRatio(palette.text.primary, bgHex),
          `${mode} text.primary on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(palette.text.secondary, bgHex),
          `${mode} text.secondary on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(palette.text.tertiary, bgHex),
          `${mode} text.tertiary on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(palette.brand.raw, bgHex),
          `${mode} brand.raw on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(palette.brand.text, bgHex),
          `${mode} brand.text on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatio(palette.brand.text, palette.brand.soft),
        `${mode} brand.text on brand.soft`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(palette.brand.foreground, palette.brand.raw),
        `${mode} brand.foreground on brand.raw`,
      ).toBeGreaterThanOrEqual(4.5);
    });

    test(`Plum ${mode}: status text (>= 4.5:1), status indicators (>= 3.0:1), solid labels (>= 4.5:1), and control border (>= 3.0:1)`, () => {
      const palette = PLUM_PALETTES[mode];
      const seed = PLUM_THEME_SEEDS[mode];

      for (const tier of SURFACE_TIERS) {
        const bgHex = palette.surfaces[tier];
        expect(
          contrastRatio(palette.border.control, bgHex),
          `${mode} border.control on ${tier}`,
        ).toBeGreaterThanOrEqual(3.0);
      }

      for (const role of STATUS_ROLES) {
        const status = palette.status[role];
        const softAlpha = role === "danger" && mode === "dark" ? 0.16 : seed.statusSoftAlpha;

        // Status indicator (raw) >= 3.0:1 on all 5 surfaces
        for (const tier of SURFACE_TIERS) {
          const bgHex = palette.surfaces[tier];
          expect(
            contrastRatio(status.raw, bgHex),
            `${mode} status.${role}.raw indicator on ${tier}`,
          ).toBeGreaterThanOrEqual(3.0);

          // Status text >= 4.5:1 on its own soft tint composited over every surface
          const ownSoftOnSurface = compositeOver(status.raw, softAlpha, bgHex);
          expect(
            contrastRatio(status.text, ownSoftOnSurface),
            `${mode} status.${role}.text on own soft over ${tier}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Status text >= 4.5:1 on all 5 surfaces + hover/selected
        for (const [surfaceName, bgHex] of Object.entries(palette.interactiveSurfaces)) {
          expect(
            contrastRatio(status.text, bgHex),
            `${mode} status.${role}.text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Solid pill label >= 4.5:1
        expect(
          contrastRatio(status.onSolid, status.solid),
          `${mode} status.${role}.onSolid on solid`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  test("Plum Dark surface hierarchy obeys elevation = lightness", () => {
    const dark = PLUM_PALETTES.dark.surfaces;
    const order: SurfaceTier[] = ["navigator", "sunken", "paper", "raised", "floating"];
    for (let i = 1; i < order.length; i++) {
      const prev = order[i - 1]!;
      const curr = order[i]!;
      expect(
        parseColor(dark[curr]).L,
        `dark ${curr} should be lighter than ${prev}`,
      ).toBeGreaterThan(parseColor(dark[prev]).L);
    }
  });
});

describe("Modular CSS token contract & Tailwind v4 build verification", () => {
  const tokensCss = fs.readFileSync(path.join(STYLES_DIR, "tokens.css"), "utf8");
  const baseCss = fs.readFileSync(path.join(STYLES_DIR, "base.css"), "utf8");
  const shellCss = fs.readFileSync(path.join(STYLES_DIR, "shell.css"), "utf8");
  const entryCss = fs.readFileSync(path.join(WEB_DIR, "styles.css"), "utf8");

  const themeInlineBlock = extractCssBlock(tokensCss, /@theme inline\s*\{([\s\S]*?)\n\}/);
  const rootBlock = extractCssBlock(tokensCss, /:root\s*\{([\s\S]*?)\n\}/);
  const darkBlock = extractCssBlock(tokensCss, /\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);

  test("tokens.css defines all 5-tier surfaces, 4-level elevation, and semantic z-index ladder", () => {
    for (const tier of SURFACE_TIERS) {
      expect(readCssVar(rootBlock, `--surface-${tier}`)).toBe(PLUM_PALETTES.light.surfaces[tier]);
      expect(readCssVar(darkBlock, `--surface-${tier}`)).toBe(PLUM_PALETTES.dark.surfaces[tier]);
    }

    for (const level of [0, 1, 2, 3]) {
      expect(readCssVar(rootBlock, `--elev-${level}`).length).toBeGreaterThan(0);
      expect(readCssVar(darkBlock, `--elev-${level}`).length).toBeGreaterThan(0);
    }
    // Dark elevation >= 1 includes top specular highlight
    for (const level of [1, 2, 3]) {
      expect(readCssVar(darkBlock, `--elev-${level}`)).toContain(
        "inset 0 1px 0 rgba(255, 255, 255, 0.05)",
      );
    }

    for (const [name, value] of Object.entries(Z_INDEX_LADDER)) {
      expect(readCssVar(rootBlock, `--z-${name}`)).toBe(String(value));
    }
  });

  test("tokens.css stays synchronized with OKLab-solved text, border, brand, and 4-role status tokens", () => {
    expect(readCssVar(rootBlock, "--text-primary")).toBe(PLUM_PALETTES.light.text.primary);
    expect(readCssVar(rootBlock, "--text-secondary")).toBe(PLUM_PALETTES.light.text.secondary);
    expect(readCssVar(rootBlock, "--text-tertiary")).toBe(PLUM_PALETTES.light.text.tertiary);
    expect(readCssVar(rootBlock, "--border-control")).toBe(PLUM_PALETTES.light.border.control);
    expect(readCssVar(rootBlock, "--brand")).toBe(PLUM_PALETTES.light.brand.raw);

    expect(readCssVar(darkBlock, "--text-primary")).toBe(PLUM_PALETTES.dark.text.primary);
    expect(readCssVar(darkBlock, "--text-secondary")).toBe(PLUM_PALETTES.dark.text.secondary);
    expect(readCssVar(darkBlock, "--text-tertiary")).toBe(PLUM_PALETTES.dark.text.tertiary);
    expect(readCssVar(darkBlock, "--border-control")).toBe(PLUM_PALETTES.dark.border.control);
    expect(readCssVar(darkBlock, "--brand")).toBe(PLUM_PALETTES.dark.brand.raw);

    for (const role of STATUS_ROLES) {
      expect(readCssVar(rootBlock, `--status-${role}-raw`)).toBe(PLUM_PALETTES.light.status[role].raw);
      expect(readCssVar(rootBlock, `--status-${role}-text`)).toBe(PLUM_PALETTES.light.status[role].text);
      expect(readCssVar(rootBlock, `--status-${role}-soft`)).toContain(`--status-${role}-raw`);
      expect(readCssVar(rootBlock, `--status-${role}-solid`)).toBe(PLUM_PALETTES.light.status[role].solid);
      expect(readCssVar(rootBlock, `--status-${role}-on-solid`)).toBe(PLUM_PALETTES.light.status[role].onSolid);

      expect(readCssVar(darkBlock, `--status-${role}-raw`)).toBe(PLUM_PALETTES.dark.status[role].raw);
      expect(readCssVar(darkBlock, `--status-${role}-text`)).toBe(PLUM_PALETTES.dark.status[role].text);
      expect(readCssVar(darkBlock, `--status-${role}-soft`)).toContain(`--status-${role}-raw`);
      expect(readCssVar(darkBlock, `--status-${role}-solid`)).toBe(PLUM_PALETTES.dark.status[role].solid);
      expect(readCssVar(darkBlock, `--status-${role}-on-solid`)).toBe(PLUM_PALETTES.dark.status[role].onSolid);
    }

    // Backwards-compatible aliases
    expect(readCssVar(rootBlock, "--token-chrome")).toBe("var(--surface-navigator)");
    expect(readCssVar(rootBlock, "--token-canvas")).toBe("var(--surface-paper)");
    expect(readCssVar(rootBlock, "--token-surface-subtle")).toBe("var(--surface-sunken)");
    expect(readCssVar(rootBlock, "--popover")).toBe("var(--surface-floating)");
  });

  test("CRITICAL COSS SAFETY: --coss-accent / --color-accent stays a neutral hover tint, never Plum purple", () => {
    expect(readCssVar(themeInlineBlock, "--color-accent")).toBe("var(--coss-accent)");
    expect(readCssVar(themeInlineBlock, "--color-brand")).toBe("var(--brand)");

    const lightAccent = readCssVar(rootBlock, "--coss-accent");
    const darkAccent = readCssVar(darkBlock, "--coss-accent");
    expect(lightAccent).toBe("rgba(24, 24, 27, 0.055)");
    expect(darkAccent).toBe("rgba(255, 255, 255, 0.06)");

    // Neutral zinc / white hover tint — chroma near 0 (not Plum purple)
    expect(chromaOf(lightAccent)).toBeLessThan(0.015);
    expect(chromaOf(darkAccent)).toBeLessThan(0.005);

    // Brand remains saturated Plum purple
    expect(chromaOf(readCssVar(rootBlock, "--brand"))).toBeGreaterThan(0.1);
    expect(chromaOf(readCssVar(darkBlock, "--brand"))).toBeGreaterThan(0.1);
  });

  test("modular CSS split includes .touch-visible and removes overflow-y: auto from .mobile-composer-dock", () => {
    for (const part of ["tokens.css", "base.css", "shell.css", "markdown.css", "diff.css"]) {
      expect(fs.existsSync(path.join(STYLES_DIR, part))).toBe(true);
      expect(entryCss).toContain(`@import "./styles/${part}";`);
    }

    expect(baseCss).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*\.touch-visible\s*\{[\s\S]*opacity:\s*1\s*!important;[\s\S]*pointer-events:\s*auto\s*!important;/);

    const dockBlock = extractCssBlock(shellCss, /\.mobile-composer-dock\s*\{([\s\S]*?)\}/);
    expect(dockBlock).not.toMatch(/overflow-y\s*:\s*auto/);
    expect(dockBlock).toMatch(/overflow\s*:\s*visible/);
  });

  test("styles.css compiles cleanly via @tailwindcss/node with all modular imports resolved", async () => {
    const { compile, optimize } = await import("@tailwindcss/node");
    const { Scanner } = await import("@tailwindcss/oxide");
    const scanner = new Scanner({ sources: [{ base: WEB_DIR, pattern: "**/*", negated: false }] });
    const candidates = scanner.scan();
    const compiler = await compile(entryCss, { base: WEB_DIR, onDependency() {} });
    const built = compiler.build(candidates);
    const optimized = optimize(built, { minify: true }).code;

    expect(built).toContain("--surface-navigator:#f3f2f5".replace(":", ": "));
    expect(optimized).toContain("--surface-paper:#141418");
    expect(optimized).toContain("--z-toast:80");
    expect(optimized).toContain(".touch-visible");
    expect(optimized).toContain(".task-diff");
    expect(optimized).toContain(".console-msg-rich");

    // Reduced-motion overrides must follow their base rules in the compiled cascade.
    const panelBaseIdx = built.indexOf("--mangosteen-panel-duration: 220ms");
    const panelReducedIdx = built.indexOf("--mangosteen-panel-duration: 0ms");
    expect(panelBaseIdx).toBeGreaterThan(-1);
    expect(panelReducedIdx).toBeGreaterThan(panelBaseIdx);

    const railBaseIdx = built.indexOf(".turn-rail-preview {");
    const railReducedIdx = built.lastIndexOf(".turn-rail-preview {");
    expect(railBaseIdx).toBeGreaterThan(-1);
    expect(railReducedIdx).toBeGreaterThan(railBaseIdx);

    const jumpBaseIdx = built.indexOf(".turn-jump-target {");
    const jumpReducedIdx = built.lastIndexOf(".turn-jump-target {");
    expect(jumpBaseIdx).toBeGreaterThan(-1);
    expect(jumpReducedIdx).toBeGreaterThan(jumpBaseIdx);

    const cursorBaseIdx = built.indexOf(".mgs-stream-cursor {");
    const cursorReducedIdx = built.lastIndexOf(".mgs-stream-cursor {");
    expect(cursorBaseIdx).toBeGreaterThan(-1);
    expect(cursorReducedIdx).toBeGreaterThan(cursorBaseIdx);
  });
});

describe("applyResolvedThemeToDom theme-color meta synchronization", () => {
  test("updates #mgs-theme-color meta tag and falls back to meta[name='theme-color']", () => {
    const originalDocument = globalThis.document;
    try {
      const htmlAttrs = new Map<string, string>();
      const htmlClasses = new Set<string>();
      const metaByIdAttrs = new Map<string, string>();
      const fallbackAttrs = new Map<string, string>();

      const makeMeta = (attrs: Map<string, string>) => ({
        tagName: "META",
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      });

      // Case 1: #mgs-theme-color exists
      (globalThis as Record<string, unknown>).document = {
        documentElement: {
          setAttribute: (k: string, v: string) => htmlAttrs.set(k, v),
          classList: {
            toggle: (cls: string, force?: boolean) => {
              if (force) htmlClasses.add(cls);
              else htmlClasses.delete(cls);
              return htmlClasses.has(cls);
            },
          },
        },
        getElementById: (id: string) => (id === "mgs-theme-color" ? makeMeta(metaByIdAttrs) : null),
        querySelector: () => makeMeta(fallbackAttrs),
      };

      applyResolvedThemeToDom("dark", "dark");
      expect(htmlAttrs.get("data-theme")).toBe("dark");
      expect(htmlAttrs.get("data-theme-mode")).toBe("dark");
      expect(htmlClasses.has("dark")).toBe(true);
      expect(metaByIdAttrs.get("content")).toBe(THEME_COLOR_META.dark);
      expect(fallbackAttrs.has("content")).toBe(false);

      applyResolvedThemeToDom("light", "system");
      expect(htmlClasses.has("dark")).toBe(false);
      expect(metaByIdAttrs.get("content")).toBe(THEME_COLOR_META.light);

      // Case 2: #mgs-theme-color absent -> falls back to meta[name="theme-color"]
      (globalThis as Record<string, unknown>).document = {
        documentElement: {
          setAttribute: (k: string, v: string) => htmlAttrs.set(k, v),
        },
        getElementById: () => null,
        querySelector: (selector: string) =>
          selector === 'meta[name="theme-color"]' ? makeMeta(fallbackAttrs) : null,
      };

      applyResolvedThemeToDom("dark");
      expect(fallbackAttrs.get("content")).toBe("#141418");
      applyResolvedThemeToDom("light");
      expect(fallbackAttrs.get("content")).toBe("#ffffff");
    } finally {
      (globalThis as Record<string, unknown>).document = originalDocument;
    }
  });
});
