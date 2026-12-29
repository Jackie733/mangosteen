import { useLayoutEffect } from "react";

function ensureViewportMeta(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) return;
  const tokens = meta.content
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^maximum-scale\s*=/i.test(part));
  const hasToken = (name: string) =>
    tokens.some((part) => part.toLowerCase().startsWith(`${name}=`));
  if (!hasToken("width")) tokens.push("width=device-width");
  if (!hasToken("initial-scale")) tokens.push("initial-scale=1");
  if (!hasToken("viewport-fit")) tokens.push("viewport-fit=cover");
  if (!hasToken("interactive-widget")) tokens.push("interactive-widget=resizes-content");
  const next = tokens.join(", ");
  if (meta.content !== next) {
    meta.content = next;
  }
}

export interface UsePhoneViewportOptions {
  /** Lock outer document scroll when the compact/mobile shell is active. */
  lockDocument?: boolean;
}

// Keep `:root --mobile-height` synced to the visible visualViewport height (above
// the soft keyboard) via rAF throttling so mobile shells, LoginGate, error
// boundaries, and portaled dialogs/sheets all inherit live keyboard-adjusted height
// without shifting `top` on visualViewport scroll/rubber-band events.
export function usePhoneViewport({ lockDocument = false }: UsePhoneViewportOptions = {}): void {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const docEl = document.documentElement;
    let rafId = 0;
    let focusOutTimer = 0;

    ensureViewportMeta();
    docEl.classList.toggle("mgs-mobile-lock", lockDocument);

    function syncHeight() {
      if (viewport) {
        if (Math.abs(viewport.scale - 1) <= 0.02) {
          docEl.style.setProperty("--mobile-height", `${Math.round(viewport.height)}px`);
        }
      } else {
        docEl.style.setProperty("--mobile-height", `${window.innerHeight}px`);
      }
      if (lockDocument && (window.scrollY !== 0 || window.scrollX !== 0)) {
        window.scrollTo(0, 0);
      }
    }

    function scheduleSync() {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncHeight();
      });
    }

    function handleFocusOut() {
      if (!lockDocument) return;
      // iOS Safari can leave window.scrollY non-zero after dismissing the soft keyboard.
      window.clearTimeout(focusOutTimer);
      focusOutTimer = window.setTimeout(() => {
        focusOutTimer = 0;
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        scheduleSync();
      }, 60);
    }

    syncHeight();
    viewport?.addEventListener("resize", scheduleSync);
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("orientationchange", scheduleSync);
    window.addEventListener("focusout", handleFocusOut);

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      if (focusOutTimer !== 0) window.clearTimeout(focusOutTimer);
      viewport?.removeEventListener("resize", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("orientationchange", scheduleSync);
      window.removeEventListener("focusout", handleFocusOut);
      docEl.classList.remove("mgs-mobile-lock");
      docEl.style.removeProperty("--mobile-height");
    };
  }, [lockDocument]);
}
