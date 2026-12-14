import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Quote } from "lucide-react";
import { Button } from "../ui/button.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

interface FloatingQuote {
  text: string;
  left: number;
  top: number;
  identity: string;
}

const BLOCK_TAGS = new Set(["P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "UL", "OL", "TABLE", "SECTION", "ARTICLE"]);

function isIgnoredElement(el: Element): boolean {
  if (el.tagName === "BUTTON") return true;
  if (el.hasAttribute("data-plan-quote-ignore")) return true;
  if (el.closest("[data-plan-quote-ignore]")) return true;
  if (el.classList.contains("console-msg-code-head")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  return false;
}

function extractRangeText(range: Range): string {
  const clone = range.cloneContents();
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (isIgnoredElement(el)) return;
    if (el.tagName === "BR") {
      out += "\n";
      return;
    }
    const before = out.length;
    el.childNodes.forEach(walk);
    if (el.tagName === "TD" || el.tagName === "TH") {
      if (out.length > before && !out.endsWith("\t")) out += "\t";
    }
    if (BLOCK_TAGS.has(el.tagName) && out.length > before && !out.endsWith("\n")) {
      out += "\n";
    }
  };
  clone.childNodes.forEach(walk);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function PlanDocumentPreview({
  content,
  identity,
  disabled = false,
  onAddQuote,
}: {
  content: string;
  /** Binds a transient selection to the current project/task/plan content. */
  identity: string;
  disabled?: boolean;
  onAddQuote: (text: string) => boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonWrapRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef<FloatingQuote | null>(null);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const pointerDownRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const [floating, setFloating] = useState<FloatingQuote | null>(null);
  const sourceRef = useRef<"pointer" | "keyboard" | null>(null);
  const floatingRef = useRef<FloatingQuote | null>(null);
  floatingRef.current = floating;

  const hide = useCallback(() => {
    snapshotRef.current = null;
    floatingRef.current = null;
    sourceRef.current = null;
    setFloating(null);
  }, []);

  const clearSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
  }, []);

  const capture = useCallback(() => {
    const container = containerRef.current;
    if (!container || disabled) return;
    // Keep a keyboard-focused quote button (and its snapshot) alive even if focus moves the selection.
    const active = document.activeElement;
    if (active && buttonWrapRef.current?.contains(active)) return;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount !== 1) {
      hide();
      return;
    }
    const range = sel.getRangeAt(0);
    if (range.collapsed || !container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      hide();
      return;
    }
    const text = extractRangeText(range);
    if (!text) {
      hide();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hide();
      return;
    }
    // Prefer the visual end rect (last for forward selections, first for reversed ones).
    let visualRect = rect;
    try {
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      if (rects.length > 0) {
        // The anchor is where the drag started, while the focus is where it was
        // released. In a reversed (bottom-up) selection the anchor is the range
        // end, so the button belongs at the first rect (the release point) rather
        // than the last one. Compare the boundary points directly: constructing a
        // range from anchor to focus collapses to the focus when it is reversed.
        const reversed =
          sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset;
        visualRect = reversed ? rects[0]! : rects[rects.length - 1]!;
      }
    } catch {
      // Fall back to the bounding rect.
    }
    const buttonSize = 32;
    let left = visualRect.right + 6;
    if (left + buttonSize > window.innerWidth - 8) left = visualRect.left - buttonSize - 6;
    left = clamp(left, 8, window.innerWidth - buttonSize - 8);
    // Anchor vertically to the whole selection bounds, not the last line:
    // using visualRect here placed the button on top of earlier selected
    // lines for multi-line selections.
    let top = rect.top - buttonSize - 6;
    if (top < 8) top = rect.bottom + 6;
    top = clamp(top, 8, window.innerHeight - buttonSize - 8);

    const next: FloatingQuote = { text, left, top, identity: identityRef.current };
    snapshotRef.current = next;
    setFloating(next);
  }, [disabled, hide]);

  const scheduleCapture = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      if (pointerDownRef.current) return;
      capture();
    });
  }, [capture]);

  // Invalidate any transient selection whenever task/project/content/disabled changes.
  useEffect(() => {
    hide();
    clearSelection();
  }, [identity, disabled, hide, clearSelection]);

  useEffect(() => {
    const onSelectionChange = () => {
      const active = document.activeElement;
      if (active && buttonWrapRef.current?.contains(active)) return;
      if (pointerDownRef.current) return;
      scheduleCapture();
    };
    const onScroll = (event: Event) => {
      const container = containerRef.current;
      const target = event.target;
      // Capturing also receives scrolls from independent panes (e.g. streamed
      // chat replies). Only invalidate when the plan or its ancestors scroll;
      // nested code/table viewports can move selected text as well.
      if (
        target === window ||
        (container && target instanceof Node && (target.contains(container) || container.contains(target)))
      ) {
        hide();
      }
    };
    const onResize = () => hide();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        hide();
        clearSelection();
        return;
      }
      if (event.key.startsWith("Arrow") && event.shiftKey) {
        sourceRef.current = "keyboard";
        const active = document.activeElement;
        // Moving focus to the quote button must not end keyboard selection extension:
        // hand focus back to the document so Shift+Arrow keeps growing the range.
        if (active && buttonWrapRef.current?.contains(active)) {
          (active as HTMLElement).blur();
        }
        return;
      }
      // Tabbing away from the quote button releases the transient selection UI so
      // focus can continue through the page instead of bouncing back to the portal.
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        buttonWrapRef.current?.contains(document.activeElement)
      ) {
        hide();
        return;
      }
      // Keyboard users reach the transient quote button with Tab, keeping the range
      // (and its snapshot) alive instead of stealing focus as soon as it appears.
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        floatingRef.current &&
        sourceRef.current === "keyboard" &&
        !buttonWrapRef.current?.contains(document.activeElement)
      ) {
        const active = document.activeElement;
        // The Plan panel lives in a focusable ScrollArea viewport; after a text click
        // that viewport holds focus, so treat it like the document for this handoff.
        const panelViewport = containerRef.current?.closest('[data-slot="scroll-area-viewport"]');
        const documentLevelFocus =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          Boolean(panelViewport && active === panelViewport);
        if (documentLevelFocus) {
          // Capture the latest range synchronously: the user may press Tab before the
          // scheduled animation-frame capture for the final Shift+Arrow step runs.
          capture();
          if (!snapshotRef.current) return;
          const button = buttonWrapRef.current?.querySelector<HTMLButtonElement>("button");
          if (button) {
            event.preventDefault();
            button.focus({ preventScroll: true });
            return;
          }
        }
      }
    };
    const onPointerDownDoc = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) {
        pointerDownRef.current = true;
        sourceRef.current = "pointer";
        return;
      }
      if (buttonWrapRef.current?.contains(target)) return;
      hide();
    };
    const onPointerUpDoc = () => {
      const wasPointer = pointerDownRef.current;
      pointerDownRef.current = false;
      if (wasPointer) scheduleCapture();
    };

    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDownDoc);
    document.addEventListener("pointerup", onPointerUpDoc);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDownDoc);
      document.removeEventListener("pointerup", onPointerUpDoc);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      hide();
      clearSelection();
    };
  }, [capture, scheduleCapture, hide, clearSelection]);

  // Keyboard selections: Tab moves focus to the quote button (see onKeyDown);
  // onPointerUp/getBoundingClientRect re-anchor the floating button while the range grows.
  const handleAdd = () => {
    const snapshot = snapshotRef.current ?? floating;
    if (!snapshot) return;
    if (snapshot.identity !== identityRef.current) {
      hide();
      clearSelection();
      return;
    }
    if (!onAddQuote(snapshot.text)) {
      // Duplicate/limit: keep the snapshot and selection so the user can adjust.
      return;
    }
    hide();
    clearSelection();
    document.getElementById("mgs-composer-input")?.focus({ preventScroll: true });
  };

  return (
    <>
      <div
        ref={containerRef}
        data-testid="plan-document-preview"
        onPointerUp={() => scheduleCapture()}
      >
        <MarkdownContent content={content} />
      </div>
      {floating &&
        createPortal(
          <div
            ref={buttonWrapRef}
            className="group fixed z-[9999]"
            style={{ left: floating.left, top: floating.top }}
          >
            {/* Solid primary surface instead of `secondary` (a ~4% alpha tint):
                the floating button often overlaps paragraph text, and a
                translucent background let glyphs and the selection highlight
                show through, covering the icon's color. */}
            <Button
              type="button"
              size="icon-sm"
              variant="default"
              data-testid="plan-quote-add-btn"
              aria-label="引用到 Composer"
              title="引用到 Composer"
              className="shadow-md"
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleAdd}
            >
              <Quote className="size-4 opacity-100" />
            </Button>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-full left-1/2 mb-1 -translate-x-1/2 rounded-md bg-foreground px-1.5 py-0.5 text-[11px] whitespace-nowrap text-background opacity-0 shadow group-hover:opacity-100 group-focus-within:opacity-100"
            >
              引用到 Composer
            </span>
          </div>,
          document.body,
        )}
    </>
  );
}
