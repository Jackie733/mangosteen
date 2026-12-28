import { useEffect, useState } from "react";
import { useUiStore, type ShellPreference } from "../stores/uiStore.ts";

export const MOBILE_SHELL_MEDIA_QUERY = "(max-width: 767px)";

export type ActiveShell = "mobile" | "desktop";

export function resolveActiveShell(preference: ShellPreference, isMobileViewport: boolean): ActiveShell {
  if (preference === "mobile") return "mobile";
  if (preference === "desktop") return "desktop";
  return isMobileViewport ? "mobile" : "desktop";
}

export function useActiveShell() {
  const shellPreference = useUiStore((s) => s.shellPreference);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches : false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia(MOBILE_SHELL_MEDIA_QUERY);
    const sync = () => setIsMobileViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  return {
    activeShell: resolveActiveShell(shellPreference, isMobileViewport),
    isMobileViewport,
    shellPreference,
    setShellPreference,
  };
}
