import { useLayoutEffect, useRef } from "react";

const MOBILE_VIEWPORT_CONTENT =
  "width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, interactive-widget=resizes-content";

// Keep the mobile app shell sized to the visible viewport height (above the soft
// keyboard) without shifting `top` on visualViewport scroll/rubber-band events,
// which otherwise moves fixed containers opposite to the user's touch direction.
export function usePhoneViewport() {
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const viewport = window.visualViewport;
    const docEl = document.documentElement;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const original = meta?.content;

    docEl.classList.add("mgs-mobile-lock");
    if (meta) {
      meta.content = MOBILE_VIEWPORT_CONTENT;
    }

    function syncHeight() {
      if (!el) return;
      if (viewport) {
        if (Math.abs(viewport.scale - 1) > 0.02) return;
        el.style.setProperty("--mobile-height", `${Math.round(viewport.height)}px`);
      } else {
        el.style.setProperty("--mobile-height", `${window.innerHeight}px`);
      }
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
    }

    function handleFocusOut() {
      // iOS Safari can leave window.scrollY non-zero after dismissing the soft keyboard.
      window.setTimeout(() => {
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        syncHeight();
      }, 60);
    }

    syncHeight();
    viewport?.addEventListener("resize", syncHeight);
    window.addEventListener("resize", syncHeight);
    window.addEventListener("orientationchange", syncHeight);
    window.addEventListener("focusout", handleFocusOut);

    return () => {
      viewport?.removeEventListener("resize", syncHeight);
      window.removeEventListener("resize", syncHeight);
      window.removeEventListener("orientationchange", syncHeight);
      window.removeEventListener("focusout", handleFocusOut);
      docEl.classList.remove("mgs-mobile-lock");
      if (meta && original) meta.content = original;
    };
  }, []);
  return root;
}
