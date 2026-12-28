import { useLayoutEffect, useRef } from "react";

// Mobile Safari can pan the visual viewport without resizing the layout viewport.
// Leave pinch zoom entirely to the browser.
export function usePhoneViewport() {
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const viewport = window.visualViewport;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const original = meta?.content;
    if (meta && original && !original.includes("viewport-fit=cover")) {
      meta.content = `${original}, viewport-fit=cover`;
    }
    function sync() {
      if (!el || !viewport || viewport.scale !== 1) return;
      el.style.setProperty("--mobile-height", `${viewport.height}px`);
      el.style.setProperty("--mobile-top", `${viewport.offsetTop}px`);
    }
    sync();
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    return () => {
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
      if (meta && original) meta.content = original;
    };
  }, []);
  return root;
}
