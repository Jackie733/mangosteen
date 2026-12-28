import { useEffect, useRef } from "react";

export const DISMISS_PRIORITY = {
  DRAWER: 40,
  POPOVER: 50,
  DIALOG: 60,
  FULLSCREEN: 70,
  CHEAT_SHEET: 75,
} as const;

export type DismissPriority = (typeof DISMISS_PRIORITY)[keyof typeof DISMISS_PRIORITY] | number;

export interface EscapeKeyEventLike {
  key: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  target?: EventTarget | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface DismissibleLayerOptions {
  /** Optional predicate to skip dismissal (e.g. nested modal or terminal focus). */
  canDismiss?: (event: KeyboardEvent) => boolean;
}

interface DismissibleLayerEntry {
  id: number;
  priority: number;
  seq: number;
  onDismiss: (event?: KeyboardEvent) => boolean | void;
  canDismiss?: (event: KeyboardEvent) => boolean;
}

let nextLayerId = 1;
let nextLayerSeq = 1;
const layers: DismissibleLayerEntry[] = [];
let globalListenerAttached = false;

export function handleDismissibleEscapeEvent(event: EscapeKeyEventLike): boolean {
  if (event.key !== "Escape") return false;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) {
    return false;
  }
  if (layers.length === 0) return false;

  const sorted = [...layers].sort((a, b) => b.priority - a.priority || b.seq - a.seq);
  for (const entry of sorted) {
    if (entry.canDismiss && !entry.canDismiss(event as KeyboardEvent)) {
      continue;
    }
    const handled = entry.onDismiss(event as KeyboardEvent);
    if (handled === false) {
      continue;
    }
    event.preventDefault?.();
    event.stopPropagation?.();
    return true;
  }
  return false;
}

function onGlobalKeyDown(event: KeyboardEvent): void {
  handleDismissibleEscapeEvent(event);
}

function attachGlobalListenerIfNeeded(): void {
  if (globalListenerAttached || typeof window === "undefined") return;
  window.addEventListener("keydown", onGlobalKeyDown, true);
  globalListenerAttached = true;
}

function detachGlobalListenerIfIdle(): void {
  if (!globalListenerAttached || layers.length > 0 || typeof window === "undefined") return;
  window.removeEventListener("keydown", onGlobalKeyDown, true);
  globalListenerAttached = false;
}

export function registerDismissibleLayer(
  priority: DismissPriority,
  onDismiss: (event?: KeyboardEvent) => boolean | void,
  options?: DismissibleLayerOptions,
): () => void {
  const id = nextLayerId++;
  const entry: DismissibleLayerEntry = {
    id,
    priority,
    seq: nextLayerSeq++,
    onDismiss,
    canDismiss: options?.canDismiss,
  };
  layers.push(entry);
  attachGlobalListenerIfNeeded();

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = layers.findIndex((item) => item.id === id);
    if (idx !== -1) {
      layers.splice(idx, 1);
    }
    detachGlobalListenerIfIdle();
  };
}

export function hasActiveDismissibleLayer(): boolean {
  return layers.length > 0;
}

export function getActiveDismissibleLayerCount(): number {
  return layers.length;
}

export function useDismissibleLayer(
  active: boolean,
  priority: DismissPriority,
  onDismiss: (event?: KeyboardEvent) => boolean | void,
  options?: DismissibleLayerOptions,
): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const canDismissRef = useRef(options?.canDismiss);
  canDismissRef.current = options?.canDismiss;

  useEffect(() => {
    if (!active) return;
    return registerDismissibleLayer(
      priority,
      (event) => onDismissRef.current(event),
      {
        canDismiss: (event) => (canDismissRef.current ? canDismissRef.current(event) : true),
      },
    );
  }, [active, priority]);
}

/** Test-only cleanup helper to guarantee isolation between unit tests. */
export function __resetDismissibleLayersForTest(): void {
  layers.length = 0;
  detachGlobalListenerIfIdle();
}
