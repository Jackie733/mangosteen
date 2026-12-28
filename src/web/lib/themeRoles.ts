/**
 * Plum Light & Plum Dark 5-tier surface token definitions and OKLab WCAG AA role solver.
 *
 * Pure module (no DOM or Node APIs) so it can be shared by runtime code and unit tests.
 */

export type PlumThemeMode = "light" | "dark";

export type SurfaceTier = "navigator" | "paper" | "raised" | "sunken" | "floating";
export type StatusRoleName = "info" | "success" | "warning" | "danger";

/** Color in OKLab space plus straight alpha in [0, 1]. */
export interface OklabColor {
  L: number;
  a: number;
  b: number;
  alpha: number;
}

/** Browser theme-color meta matching --surface-paper for each resolved Plum theme. */
export const THEME_COLOR_META: Record<PlumThemeMode, string> = {
  light: "#ffffff",
  dark: "#141418",
} as const;

/** Semantic Z-Index ladder shared across desktop, tablet, and mobile shells. */
export const Z_INDEX_LADDER = {
  base: 0,
  panel: 10,
  sticky: 20,
  rail: 30,
  drawer: 40,
  popover: 50,
  dialog: 60,
  fullscreen: 70,
  toast: 80,
} as const;

export interface PlumThemeSeed {
  mode: PlumThemeMode;
  surfaces: Record<SurfaceTier, string>;
  brand: string;
  text: string;
  textSecondary: string;
  /** Neutral hover tint for coss UI `--coss-accent` / `--color-accent`. */
  cossAccent: string;
  /** Alpha for brand-tinted selected surfaces. */
  selectedAlpha: number;
  /** Alpha for status soft chips/badges/diff backgrounds. */
  statusSoftAlpha: number;
  status: Record<StatusRoleName, string>;
}

export interface SolvedStatusRole {
  raw: string;
  text: string;
  soft: string;
  solid: string;
  onSolid: string;
}

export interface SolvedPlumPalette {
  mode: PlumThemeMode;
  themeColorMeta: string;
  surfaces: Record<SurfaceTier, string>;
  /** All 5 surfaces plus hover-composited and selected-composited surfaces. */
  interactiveSurfaces: Record<string, string>;
  brand: {
    raw: string;
    text: string;
    foreground: string;
    soft: string;
  };
  text: {
    primary: string;
    secondary: string;
    tertiary: string;
  };
  border: {
    control: string;
  };
  cossAccent: string;
  status: Record<StatusRoleName, SolvedStatusRole>;
}

// ───────────────────────── Color Math (sRGB <-> OKLab & WCAG 2.x) ─────────────────────────

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const toLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const toGamma = (c: number): number =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

export function rgbToOklab(r: number, g: number, b: number, alpha = 1): OklabColor {
  const R = toLinear(r);
  const G = toLinear(g);
  const B = toLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    alpha,
  };
}

export function oklabToLinearRgb(c: Pick<OklabColor, "L" | "a" | "b">): [number, number, number] {
  const l = Math.pow(c.L + 0.3963377774 * c.a + 0.2158037573 * c.b, 3);
  const m = Math.pow(c.L - 0.1055613458 * c.a - 0.0638541728 * c.b, 3);
  const s = Math.pow(c.L - 0.0894841775 * c.a - 1.291485548 * c.b, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function oklabToRgb(c: OklabColor): [number, number, number] {
  const [r, g, b] = oklabToLinearRgb(c);
  return [clamp01(toGamma(r)), clamp01(toGamma(g)), clamp01(toGamma(b))];
}

function inSrgbGamut(c: OklabColor): boolean {
  return oklabToLinearRgb(c).every((v) => v >= -1e-4 && v <= 1 + 1e-4);
}

/** Reduce OKLab chroma at constant lightness & hue until inside sRGB gamut. */
export function gamutMapOklab(c: OklabColor): OklabColor {
  if (inSrgbGamut(c)) return c;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const k = (lo + hi) / 2;
    if (inSrgbGamut({ ...c, a: c.a * k, b: c.b * k })) lo = k;
    else hi = k;
  }
  return { ...c, a: c.a * lo, b: c.b * lo };
}

/** Parse hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), `rgb()`/`rgba()`, `oklab()`, `oklch()`. */
export function parseColor(input: string | OklabColor): OklabColor {
  if (typeof input !== "string") return input;
  const s = input.trim().toLowerCase();
  const parseNum = (token: string, pctScale = 1): number =>
    token.endsWith("%") ? (parseFloat(token) / 100) * pctScale : parseFloat(token);

  if (s.startsWith("#")) {
    let hex = s.slice(1);
    if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) {
      throw new Error(`Invalid hex color: ${input}`);
    }
    if (hex.length === 3 || hex.length === 4) {
      hex = hex
        .split("")
        .map((ch) => ch + ch)
        .join("");
    }
    const channel = (offset: number) => parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return rgbToOklab(
      channel(0),
      channel(2),
      channel(4),
      hex.length === 8 ? channel(6) : 1,
    );
  }

  const fnMatch = s.match(/^([a-z]+)\((.*)\)$/);
  if (!fnMatch) throw new Error(`Unsupported color syntax: ${input}`);
  const fn = fnMatch[1]!;
  let body = fnMatch[2]!.replace(/,/g, " ").replace(/\s*\/\s*/, " / ").trim();
  let alpha = 1;
  if (body.includes(" / ")) {
    const [channels, alphaPart] = body.split(" / ");
    body = channels!.trim();
    alpha = parseNum(alphaPart!.trim());
  }
  const parts = body.split(/\s+/);

  if (fn === "rgb" || fn === "rgba") {
    if (parts.length === 4) alpha = parseNum(parts[3]!);
    const ch = (t: string) => (t.endsWith("%") ? parseFloat(t) / 100 : parseFloat(t) / 255);
    const color = rgbToOklab(ch(parts[0]!), ch(parts[1]!), ch(parts[2]!), alpha);
    if (![color.L, color.a, color.b, color.alpha].every(Number.isFinite)) {
      throw new Error(`Invalid rgb color: ${input}`);
    }
    return color;
  }

  if (fn === "oklab") {
    const color: OklabColor = {
      L: parseNum(parts[0]!),
      a: parseNum(parts[1]!, 0.4),
      b: parseNum(parts[2]!, 0.4),
      alpha,
    };
    if (![color.L, color.a, color.b, color.alpha].every(Number.isFinite)) {
      throw new Error(`Invalid oklab color: ${input}`);
    }
    return color;
  }

  if (fn === "oklch") {
    const L = parseNum(parts[0]!);
    const C = parseNum(parts[1]!, 0.4);
    const H = (parseFloat(parts[2]!) * Math.PI) / 180;
    const color: OklabColor = {
      L,
      a: C * Math.cos(H),
      b: C * Math.sin(H),
      alpha,
    };
    if (![color.L, color.a, color.b, color.alpha].every(Number.isFinite)) {
      throw new Error(`Invalid oklch color: ${input}`);
    }
    return color;
  }

  throw new Error(`Unsupported color function: ${input}`);
}

export function toHex(c: OklabColor): string {
  return (
    "#" +
    oklabToRgb(c)
      .map((v) => Math.round(v * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

export function chromaOf(color: string | OklabColor): number {
  const c = parseColor(color);
  return Math.hypot(c.a, c.b);
}

/** Linear interpolation in OKLab space (`p` = share of `x`, in [0, 1]). */
export function mixOklab(x: OklabColor, y: OklabColor, p: number): OklabColor {
  return {
    L: x.L * p + y.L * (1 - p),
    a: x.a * p + y.a * (1 - p),
    b: x.b * p + y.b * (1 - p),
    alpha: 1,
  };
}

/** Standard browser sRGB alpha compositing (`top` at `alpha` over opaque `bottom`). */
export function compositeOver(
  top: string | OklabColor,
  alpha: number,
  bottom: string | OklabColor,
): OklabColor {
  const t = oklabToRgb(parseColor(top));
  const b = oklabToRgb(parseColor(bottom));
  return rgbToOklab(
    t[0] * alpha + b[0] * (1 - alpha),
    t[1] * alpha + b[1] * (1 - alpha),
    t[2] * alpha + b[2] * (1 - alpha),
    1,
  );
}

/** Exact WCAG 2.x relative luminance in [0, 1]. */
export function relativeLuminance(color: string | OklabColor): number {
  const [r, g, b] = oklabToRgb(parseColor(color)).map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Exact WCAG 2.x contrast ratio in [1, 21]. */
export function contrastRatio(a: string | OklabColor, b: string | OklabColor): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function minContrastAgainst(
  color: string | OklabColor,
  surfaces: ReadonlyArray<string | OklabColor>,
): number {
  return Math.min(...surfaces.map((s) => contrastRatio(color, s)));
}

// ───────────────────────── OKLab Contrast Solvers ─────────────────────────

/** Rounding safety buffer so 8-bit hex quantization never drops below the target ratio. */
const QUANTIZATION_MARGIN = 0.05;

/**
 * Bisect OKLab mix share `p` of `ink` into `base` until the result meets `targetContrast`
 * against every surface in `surfaces`.
 */
export function solveMixForContrast(
  ink: OklabColor,
  base: OklabColor,
  surfaces: ReadonlyArray<OklabColor>,
  targetContrast: number,
): OklabColor {
  const maxReachable = minContrastAgainst(ink, surfaces);
  if (maxReachable < targetContrast) return ink;
  const goal = Math.min(targetContrast + QUANTIZATION_MARGIN, maxReachable);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (minContrastAgainst(mixOklab(ink, base, mid), surfaces) >= goal) hi = mid;
    else lo = mid;
  }
  return mixOklab(ink, base, hi);
}

/**
 * Adjust OKLab lightness `L` (preserving hue and gamut-mapping chroma) so `color`
 * reaches `targetContrast` against every surface in `surfaces`.
 */
export function solveLightnessForContrast(
  color: OklabColor,
  surfaces: ReadonlyArray<OklabColor>,
  targetContrast: number,
  mode: PlumThemeMode,
): OklabColor {
  const goal = targetContrast + QUANTIZATION_MARGIN;
  if (minContrastAgainst(color, surfaces) >= goal) return color;

  let lo = mode === "light" ? 0 : color.L;
  let hi = mode === "light" ? color.L : 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    const candidate = gamutMapOklab({ ...color, L: mid });
    const passes = minContrastAgainst(candidate, surfaces) >= goal;
    if (mode === "light") {
      if (passes) lo = mid;
      else hi = mid;
    } else {
      if (passes) hi = mid;
      else lo = mid;
    }
  }
  return gamutMapOklab({ ...color, L: mode === "light" ? lo : hi });
}

const WHITE = parseColor("#ffffff");
const DARK_INK = parseColor("#18181b");

function solveSolidPair(rawHex: string): { solid: string; onSolid: string } {
  const raw = parseColor(rawHex);
  if (contrastRatio(WHITE, raw) >= 4.5) {
    return { solid: rawHex, onSolid: "#ffffff" };
  }
  // Try slight darkening (<= 0.16 OKLab L) for white text; otherwise keep crisp raw fill with dark ink.
  const darkened = solveLightnessForContrast(raw, [WHITE], 4.55, "light");
  if (raw.L - darkened.L <= 0.16 && contrastRatio(WHITE, darkened) >= 4.5) {
    return { solid: toHex(darkened), onSolid: "#ffffff" };
  }
  if (contrastRatio(DARK_INK, raw) >= 4.5) {
    return { solid: rawHex, onSolid: "#18181b" };
  }
  return { solid: toHex(darkened), onSolid: "#ffffff" };
}

// ───────────────────────── Plum Light & Plum Dark Seeds ─────────────────────────

export const PLUM_THEME_SEEDS: Record<PlumThemeMode, PlumThemeSeed> = {
  light: {
    mode: "light",
    surfaces: {
      navigator: "#f3f2f5",
      paper: "#ffffff",
      raised: "#ffffff",
      sunken: "#f5f5f7",
      floating: "#ffffff",
    },
    brand: "#7a2264",
    text: "#18181b",
    textSecondary: "#52525b",
    cossAccent: "rgba(24, 24, 27, 0.055)",
    selectedAlpha: 0.1,
    statusSoftAlpha: 0.1,
    status: {
      info: "#0369a1",
      success: "#15803d",
      warning: "#b45309",
      danger: "#c81e1e",
    },
  },
  dark: {
    mode: "dark",
    surfaces: {
      navigator: "#0c0c0f",
      sunken: "#101014",
      paper: "#141418",
      raised: "#1b1b21",
      floating: "#222229",
    },
    brand: "#df86cc",
    text: "#f4f4f5",
    textSecondary: "#a1a1aa",
    cossAccent: "rgba(255, 255, 255, 0.06)",
    selectedAlpha: 0.16,
    statusSoftAlpha: 0.15,
    status: {
      info: "#60a5fa",
      success: "#34d399",
      warning: "#fbbf24",
      danger: "#f87171",
    },
  },
};

export function solvePlumThemePalette(mode: PlumThemeMode): SolvedPlumPalette {
  const seed = PLUM_THEME_SEEDS[mode];
  const surfaceEntries = Object.entries(seed.surfaces) as Array<[SurfaceTier, string]>;
  const baseSurfaces = surfaceEntries.map(([, hex]) => parseColor(hex));
  const hoverTint = parseColor(seed.cossAccent);
  const brandColor = parseColor(seed.brand);
  const ink = parseColor(seed.text);
  const paper = parseColor(seed.surfaces.paper);

  const interactiveSurfaces: Record<string, string> = {};
  const interactiveSurfaceColors: OklabColor[] = [];

  for (const [tier, hex] of surfaceEntries) {
    const base = parseColor(hex);
    interactiveSurfaces[tier] = hex;
    interactiveSurfaceColors.push(base);

    const hovered = compositeOver({ ...hoverTint, alpha: 1 }, hoverTint.alpha, base);
    interactiveSurfaces[`${tier}:hover`] = toHex(hovered);
    interactiveSurfaceColors.push(hovered);

    const selected = compositeOver(brandColor, seed.selectedAlpha, base);
    interactiveSurfaces[`${tier}:selected`] = toHex(selected);
    interactiveSurfaceColors.push(selected);
  }

  const textTertiary = toHex(solveMixForContrast(ink, paper, interactiveSurfaceColors, 4.6));
  const borderControl = toHex(solveMixForContrast(ink, paper, baseSurfaces, 3.05));

  const brandSoft = toHex(compositeOver(brandColor, seed.selectedAlpha, paper));
  const brandTextSurfaces = [
    ...interactiveSurfaceColors,
    ...baseSurfaces.map((s) => compositeOver(brandColor, seed.selectedAlpha, s)),
  ];
  const brandText = toHex(solveLightnessForContrast(brandColor, brandTextSurfaces, 4.55, mode));
  const brandForeground = mode === "light" ? "#ffffff" : seed.surfaces.paper;

  const statusRoles = {} as Record<StatusRoleName, SolvedStatusRole>;
  for (const role of ["info", "success", "warning", "danger"] as const) {
    const rawHex = seed.status[role];
    const rawColor = parseColor(rawHex);
    const softAlpha = role === "danger" && mode === "dark" ? 0.16 : seed.statusSoftAlpha;
    const statusSoftSurfaces = [
      ...interactiveSurfaceColors,
      ...baseSurfaces.map((s) => compositeOver(rawColor, softAlpha, s)),
    ];
    const solvedText = solveLightnessForContrast(rawColor, statusSoftSurfaces, 4.55, mode);
    const { solid, onSolid } = solveSolidPair(rawHex);
    statusRoles[role] = {
      raw: rawHex,
      text: toHex(solvedText),
      soft: toHex(compositeOver(rawColor, softAlpha, paper)),
      solid,
      onSolid,
    };
  }

  return {
    mode,
    themeColorMeta: THEME_COLOR_META[mode],
    surfaces: { ...seed.surfaces },
    interactiveSurfaces,
    brand: {
      raw: seed.brand,
      text: brandText,
      foreground: brandForeground,
      soft: brandSoft,
    },
    text: {
      primary: seed.text,
      secondary: seed.textSecondary,
      tertiary: textTertiary,
    },
    border: {
      control: borderControl,
    },
    cossAccent: seed.cossAccent,
    status: statusRoles,
  };
}

/** Precomputed, WCAG AA-verified Plum Light and Plum Dark palettes. */
export const PLUM_PALETTES: Record<PlumThemeMode, SolvedPlumPalette> = {
  light: solvePlumThemePalette("light"),
  dark: solvePlumThemePalette("dark"),
};
