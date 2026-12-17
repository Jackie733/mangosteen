import { describe, expect, test } from "bun:test";
import {
  DARK_MEDIA_QUERY,
  THEME_STORAGE_KEY,
  getNextThemeMode,
  getSystemTheme,
  getThemeModeLabel,
  parseStoredTheme,
  persistTheme,
  readStoredTheme,
  resolveTheme,
  resolveThemeFromStorageEvent,
  subscribeSystemTheme,
  type ThemeMediaQueryListLike,
} from "../../src/web/lib/theme.ts";

describe("web theme helpers", () => {
  test("parses stored theme modes and defaults to system when unset or invalid", () => {
    expect(parseStoredTheme("light")).toBe("light");
    expect(parseStoredTheme("dark")).toBe("dark");
    expect(parseStoredTheme("system")).toBe("system");
    expect(parseStoredTheme(null)).toBe("system");
    expect(parseStoredTheme(undefined)).toBe("system");
    expect(parseStoredTheme("unknown")).toBe("system");
  });

  test("reads and persists theme preference safely", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(readStoredTheme(storage)).toBe("system");
    persistTheme("dark", storage);
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(readStoredTheme(storage)).toBe("dark");

    persistTheme("system", storage);
    expect(readStoredTheme(storage)).toBe("system");

    const throwingStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readStoredTheme(throwingStorage)).toBe("system");
    expect(() => persistTheme("light", throwingStorage)).not.toThrow();
  });

  test("resolves explicit modes directly and follows system preference in system mode", () => {
    expect(getSystemTheme((q) => ({ matches: q === DARK_MEDIA_QUERY }))).toBe("dark");
    expect(getSystemTheme(() => ({ matches: false }))).toBe("light");

    expect(resolveTheme("light", "dark")).toBe("light");
    expect(resolveTheme("dark", "light")).toBe("dark");
    expect(resolveTheme("system", "dark")).toBe("dark");
    expect(resolveTheme("system", "light")).toBe("light");
  });

  test("cycles modes and provides Chinese labels", () => {
    expect(getNextThemeMode("light")).toBe("dark");
    expect(getNextThemeMode("dark")).toBe("system");
    expect(getNextThemeMode("system")).toBe("light");

    expect(getThemeModeLabel("light")).toBe("浅色");
    expect(getThemeModeLabel("dark")).toBe("深色");
    expect(getThemeModeLabel("system")).toBe("跟随设备");
  });

  test("subscribes to prefers-color-scheme changes with addEventListener and legacy addListener", () => {
    const modernListeners: Array<(event: { matches: boolean }) => void> = [];
    const modernMql: ThemeMediaQueryListLike = {
      matches: false,
      addEventListener: (_type, listener) => {
        modernListeners.push(listener);
      },
      removeEventListener: (_type, listener) => {
        const idx = modernListeners.indexOf(listener);
        if (idx >= 0) modernListeners.splice(idx, 1);
      },
    };
    const observedModern: string[] = [];
    const unsubModern = subscribeSystemTheme((next) => observedModern.push(next), modernMql);
    modernListeners[0]?.({ matches: true });
    modernListeners[0]?.({ matches: false });
    unsubModern();
    expect(modernListeners.length).toBe(0);
    expect(observedModern).toEqual(["dark", "light"]);

    const legacyListeners: Array<(event: { matches: boolean }) => void> = [];
    const legacyMql: ThemeMediaQueryListLike = {
      matches: true,
      addListener: (listener) => {
        legacyListeners.push(listener);
      },
      removeListener: (listener) => {
        const idx = legacyListeners.indexOf(listener);
        if (idx >= 0) legacyListeners.splice(idx, 1);
      },
    };
    const observedLegacy: string[] = [];
    const unsubLegacy = subscribeSystemTheme((next) => observedLegacy.push(next), legacyMql);
    legacyListeners[0]?.({ matches: false });
    unsubLegacy();
    expect(legacyListeners.length).toBe(0);
    expect(observedLegacy).toEqual(["light"]);
  });

  test("resolves cross-tab storage events from latest localStorage state and handles clear()", () => {
    const store = new Map<string, string>();
    const localStorageMock = {
      getItem: (key: string) => store.get(key) ?? null,
    };
    const otherStorageMock = {
      getItem: () => "dark",
    };

    // Unrelated key is ignored.
    store.set(THEME_STORAGE_KEY, "light");
    expect(resolveThemeFromStorageEvent({ key: "other.key", storageArea: localStorageMock }, localStorageMock)).toBeNull();

    // Events from another storage area (e.g. sessionStorage) are ignored.
    expect(
      resolveThemeFromStorageEvent({ key: THEME_STORAGE_KEY, storageArea: otherStorageMock }, localStorageMock),
    ).toBeNull();
    expect(resolveThemeFromStorageEvent({ key: null, storageArea: otherStorageMock }, localStorageMock)).toBeNull();

    // Delayed storage event with stale payload still resolves latest localStorage value ("light").
    expect(
      resolveThemeFromStorageEvent({ key: THEME_STORAGE_KEY, storageArea: localStorageMock }, localStorageMock),
    ).toBe("light");

    // localStorage.clear() dispatches key === null and restores follow-device ("system").
    store.clear();
    expect(resolveThemeFromStorageEvent({ key: null, storageArea: localStorageMock }, localStorageMock)).toBe("system");
  });
});
