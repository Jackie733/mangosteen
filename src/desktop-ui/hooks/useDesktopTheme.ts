import { useCallback, useEffect, useState } from "react";
import {
  applyResolvedThemeToDom,
  persistTheme,
  readStoredTheme,
  resolveTheme,
  resolveThemeFromStorageEvent,
  subscribeSystemTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "../../web/lib/theme.ts";

export function useDesktopTheme(): {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode: (next: ThemeMode) => void;
} {
  const [mode, setModeState] = useState<ThemeMode>(() => readStoredTheme());
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(readStoredTheme()));

  const applyMode = useCallback((nextMode: ThemeMode) => {
    const nextResolved = resolveTheme(nextMode);
    setModeState(nextMode);
    setResolved(nextResolved);
    applyResolvedThemeToDom(nextResolved, nextMode);
  }, []);

  const setMode = useCallback(
    (nextMode: ThemeMode) => {
      persistTheme(nextMode);
      applyMode(nextMode);
    },
    [applyMode],
  );

  useEffect(() => {
    applyMode(readStoredTheme());
  }, [applyMode]);

  useEffect(() => {
    const unsubSystem = subscribeSystemTheme((sysTheme) => {
      if (readStoredTheme() === "system") {
        setResolved(sysTheme);
        applyResolvedThemeToDom(sysTheme, "system");
      }
    });

    const onStorage = (event: StorageEvent) => {
      const next = resolveThemeFromStorageEvent(event);
      if (next) applyMode(next);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      unsubSystem();
      window.removeEventListener("storage", onStorage);
    };
  }, [applyMode]);

  return { mode, resolved, setMode };
}
