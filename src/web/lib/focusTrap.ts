import type { KeyboardEvent as ReactKeyboardEvent } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

export function isElementFocusable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (!el.isConnected) return false;
  if (el.closest("[inert]")) return false;
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
  if (el.getClientRects().length === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => isElementFocusable(el));
}

export function trapTabKey(
  event: KeyboardEvent | ReactKeyboardEvent,
  container: HTMLElement | null,
): boolean {
  if (event.key !== "Tab" || !container) return false;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return true;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement;

  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }

  if (event.shiftKey) {
    if (active === first || active === container) {
      event.preventDefault();
      last.focus();
      return true;
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

export function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[data-slot="dialog-popup"], [data-slot="alert-dialog-popup"]'),
  );
}

export function hasOpenFloatingPopup(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[data-popup-open], [role="menu"], [role="listbox"], [data-slot="popover-popup"], [data-testid="plan-quote-add-btn"]',
    ),
  );
}

/**
 * Resolves a safe finalFocus target for Base UI Dialogs.
 * If the preferred trigger is still connected and not inside an inert container (e.g. desktop),
 * returns it (or `true` to let Base UI use its tracked element). If it became inert (e.g. a
 * button inside the mobile sidebar drawer that closed upon opening the dialog), falls back to
 * the visible sidebar expand trigger, composer input, or main landmark.
 */
export function resolveSafeDialogFinalFocus(
  preferred?: HTMLElement | null,
): boolean | HTMLElement {
  if (preferred && isElementFocusable(preferred)) {
    return preferred;
  }
  if (typeof document === "undefined") return true;
  const fallbackSelectors = [
    '[data-testid="sidebar-expand-btn"]',
    "#mgs-composer-input",
    "#mgs-main-content",
  ];
  for (const selector of fallbackSelectors) {
    const candidate = document.querySelector<HTMLElement>(selector);
    if (candidate && candidate.isConnected && !candidate.closest("[inert]")) {
      return candidate;
    }
  }
  return true;
}
