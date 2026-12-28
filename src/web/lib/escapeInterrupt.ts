import { useEffect, useRef } from "react";
import { hasActiveDismissibleLayer, type EscapeKeyEventLike } from "./dismissibleLayer.ts";
import { hasOpenFloatingPopup, hasOpenModalDialog } from "./focusTrap.ts";

export const ESCAPE_INTERRUPT_WINDOW_MS = 1800;

export interface EscapeInterruptControllerOptions {
  windowMs?: number;
  onFirstPress?: () => void;
  onInterrupt: () => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface EscapeInterruptController {
  isArmed: () => boolean;
  handleEscape: () => "armed" | "interrupted";
  reset: () => void;
  dispose: () => void;
}

export function createEscapeInterruptController(
  options: EscapeInterruptControllerOptions,
): EscapeInterruptController {
  const windowMs = options.windowMs ?? ESCAPE_INTERRUPT_WINDOW_MS;
  const schedule = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));

  let armed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const reset = () => {
    armed = false;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const handleEscape = (): "armed" | "interrupted" => {
    if (!armed) {
      armed = true;
      timer = schedule(() => {
        armed = false;
        timer = null;
      }, windowMs);
      options.onFirstPress?.();
      return "armed";
    }
    reset();
    options.onInterrupt();
    return "interrupted";
  };

  return {
    isArmed: () => armed,
    handleEscape,
    reset,
    dispose: reset,
  };
}

export function shouldHandleEscapeInterrupt(event: EscapeKeyEventLike): boolean {
  if (event.key !== "Escape") return false;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) {
    return false;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return false;
  }
  if (hasActiveDismissibleLayer()) return false;
  if (hasOpenModalDialog() || hasOpenFloatingPopup()) return false;

  if (typeof document !== "undefined") {
    if (document.querySelector('[data-testid="fullscreen-artifact-overlay"]')) {
      return false;
    }
  }

  const target = event.target as { closest?: (selector: string) => Element | null } | null;
  if (target && typeof target.closest === "function") {
    if (target.closest(".xterm")) return false;
    // Allow open side panels / mobile drawers to dismiss themselves on Esc first.
    if (target.closest('#mgs-right-panel[data-open="true"]')) return false;
    if (target.closest('#mgs-sidebar[data-open="true"] [role="dialog"]')) return false;
  }

  return true;
}

export interface UseEscapeInterruptGuardOptions {
  active: boolean;
  windowMs?: number;
  onFirstPress?: () => void;
  onInterrupt: () => void;
}

export function useEscapeInterruptGuard({
  active,
  windowMs = ESCAPE_INTERRUPT_WINDOW_MS,
  onFirstPress,
  onInterrupt,
}: UseEscapeInterruptGuardOptions): void {
  const onFirstPressRef = useRef(onFirstPress);
  onFirstPressRef.current = onFirstPress;
  const onInterruptRef = useRef(onInterrupt);
  onInterruptRef.current = onInterrupt;

  useEffect(() => {
    if (!active || typeof window === "undefined") return;

    const controller = createEscapeInterruptController({
      windowMs,
      onFirstPress: () => onFirstPressRef.current?.(),
      onInterrupt: () => onInterruptRef.current(),
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleEscapeInterrupt(event)) return;
      event.preventDefault();
      controller.handleEscape();
    };

    window.addEventListener("keydown", onKeyDown, false);
    return () => {
      window.removeEventListener("keydown", onKeyDown, false);
      controller.dispose();
    };
  }, [active, windowMs]);
}
