import { THEME_COLOR_META } from "./themeRoles.ts";

export { THEME_COLOR_META };

export type ThemeMode = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "mgs.theme";
export const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export function parseStoredTheme(raw: string | null | undefined): ThemeMode {
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw;
  }
  return "system";
}

export function readStoredTheme(storage?: Pick<Storage, "getItem"> | null): ThemeMode {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    return parseStoredTheme(target?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function persistTheme(
  theme: ThemeMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    target?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage write failures in restricted browser environments.
  }
}

export function getSystemTheme(
  matchMediaFn?: ((query: string) => { matches: boolean }) | null,
): ResolvedTheme {
  const matcher =
    matchMediaFn ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? (query: string) => window.matchMedia(query)
      : null);
  return matcher?.(DARK_MEDIA_QUERY).matches ? "dark" : "light";
}

export function resolveTheme(theme: ThemeMode, systemTheme?: ResolvedTheme): ResolvedTheme {
  if (theme === "light" || theme === "dark") return theme;
  return systemTheme ?? getSystemTheme();
}

export function getNextThemeMode(current: ThemeMode): ThemeMode {
  switch (current) {
    case "light":
      return "dark";
    case "dark":
      return "system";
    case "system":
      return "light";
  }
}

export function getThemeModeLabel(theme: ThemeMode): string {
  switch (theme) {
    case "light":
      return "浅色";
    case "dark":
      return "深色";
    case "system":
      return "跟随设备";
  }
}

export function applyResolvedThemeToDom(
  resolvedTheme: ResolvedTheme,
  themeMode?: ThemeMode,
): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", resolvedTheme);
  document.documentElement.classList?.toggle("dark", resolvedTheme === "dark");
  if (themeMode) {
    document.documentElement.setAttribute("data-theme-mode", themeMode);
  }
  const color = THEME_COLOR_META[resolvedTheme];
  const byId =
    typeof document.getElementById === "function"
      ? document.getElementById("mgs-theme-color")
      : null;
  if (byId && byId.tagName.toLowerCase() === "meta") {
    byId.setAttribute("content", color);
    return;
  }
  const fallback =
    typeof document.querySelector === "function"
      ? document.querySelector('meta[name="theme-color"]')
      : null;
  if (fallback) {
    fallback.setAttribute("content", color);
  }
}

export interface ThemeStorageEventLike {
  key: string | null;
  storageArea?: Pick<Storage, "getItem"> | null;
}

export function resolveThemeFromStorageEvent(
  event: ThemeStorageEventLike,
  localStorageRef?: Pick<Storage, "getItem"> | null,
): ThemeMode | null {
  const storage =
    localStorageRef ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (event.storageArea && storage && event.storageArea !== storage) {
    return null;
  }
  if (event.key !== null && event.key !== THEME_STORAGE_KEY) {
    return null;
  }
  return readStoredTheme(storage);
}

export interface ThemeMediaQueryListLike {
  matches: boolean;
  addEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
  addListener?: (listener: (event: { matches: boolean }) => void) => void;
  removeListener?: (listener: (event: { matches: boolean }) => void) => void;
}

export function subscribeSystemTheme(
  onChange: (systemTheme: ResolvedTheme) => void,
  mediaQueryList?: ThemeMediaQueryListLike | null,
): () => void {
  const mql: ThemeMediaQueryListLike | null =
    mediaQueryList ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(DARK_MEDIA_QUERY)
      : null);
  if (!mql) return () => {};

  const handleChange = (event: { matches: boolean }) => {
    onChange(event.matches ? "dark" : "light");
  };

  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", handleChange);
    return () => mql.removeEventListener?.("change", handleChange);
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(handleChange);
    return () => mql.removeListener?.(handleChange);
  }
  return () => {};
}
