import { useCallback, useEffect } from "react";
import {
  applyResolvedThemeToDom,
  readStoredTheme,
  resolveThemeFromStorageEvent,
  subscribeSystemTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "../../web/lib/theme.ts";
import { useUiStore } from "../../web/stores/uiStore.ts";

export function useDesktopTheme(): {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode: (next: ThemeMode) => void;
} {
  const mode = useUiStore((s) => s.theme);
  const resolved = useUiStore((s) => s.resolvedTheme);
  const setStoreTheme = useUiStore((s) => s.setTheme);

  const setMode = useCallback(
    (nextMode: ThemeMode) => {
      setStoreTheme(nextMode);
    },
    [setStoreTheme],
  );

  useEffect(() => {
    setStoreTheme(readStoredTheme());
  }, [setStoreTheme]);

  useEffect(() => {
    const unsubSystem = subscribeSystemTheme((sysTheme) => {
      if (readStoredTheme() === "system") {
        applyResolvedThemeToDom(sysTheme, "system");
        useUiStore.setState({ resolvedTheme: sysTheme });
      }
    });

    const onStorage = (event: StorageEvent) => {
      const next = resolveThemeFromStorageEvent(event);
      if (next) setStoreTheme(next);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      unsubSystem();
      window.removeEventListener("storage", onStorage);
    };
  }, [setStoreTheme]);

  return { mode, resolved, setMode };
}
