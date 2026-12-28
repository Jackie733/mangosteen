import { useEffect, useState } from "react";
import { useUiStore, type ShellPreference } from "../stores/uiStore.ts";

export const MOBILE_SHELL_MEDIA_QUERY = "(max-width: 767px)";
export const EXPANDED_SHELL_MEDIA_QUERY = "(min-width: 1200px)";

export type ActiveShell = "mobile" | "desktop";
export type ShellTier = "compact" | "medium" | "expanded";

export function resolveActiveShell(preference: ShellPreference, isMobileViewport: boolean): ActiveShell {
  if (preference === "mobile") return "mobile";
  if (preference === "desktop") return "desktop";
  return isMobileViewport ? "mobile" : "desktop";
}

export function resolveShellTier(
  preference: ShellPreference,
  isMobileViewport: boolean,
  isExpandedViewport: boolean,
): ShellTier {
  if (preference === "mobile") return "compact";
  if (preference === "desktop") return "expanded";
  if (isMobileViewport) return "compact";
  return isExpandedViewport ? "expanded" : "medium";
}

export function useActiveShell() {
  const shellPreference = useUiStore((s) => s.shellPreference);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches : false,
  );
  const [isExpandedViewport, setIsExpandedViewport] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(EXPANDED_SHELL_MEDIA_QUERY).matches : true,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mobileMq = window.matchMedia(MOBILE_SHELL_MEDIA_QUERY);
    const expandedMq = window.matchMedia(EXPANDED_SHELL_MEDIA_QUERY);
    const sync = () => {
      setIsMobileViewport(mobileMq.matches);
      setIsExpandedViewport(expandedMq.matches);
    };
    sync();
    mobileMq.addEventListener("change", sync);
    expandedMq.addEventListener("change", sync);
    return () => {
      mobileMq.removeEventListener("change", sync);
      expandedMq.removeEventListener("change", sync);
    };
  }, []);

  return {
    activeShell: resolveActiveShell(shellPreference, isMobileViewport),
    shellTier: resolveShellTier(shellPreference, isMobileViewport, isExpandedViewport),
    isMobileViewport,
    isExpandedViewport,
    shellPreference,
    setShellPreference,
  };
}
