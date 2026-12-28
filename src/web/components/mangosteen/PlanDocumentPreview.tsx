import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Quote } from "lucide-react";
import { Button } from "../ui/button.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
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
  onEdit,
  onAddQuote,
}: {
  content: string;
  /** Binds a transient selection to the current project/task/plan content. */
  identity: string;
  disabled?: boolean;
  onEdit?: () => void;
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
    let visualRect = rect;
    try {
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      if (rects.length > 0) {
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
        if (floatingRef.current) {
          event.preventDefault();
        }
        hide();
        clearSelection();
        return;
      }
      if (event.key.startsWith("Arrow") && event.shiftKey) {
        sourceRef.current = "keyboard";
        const active = document.activeElement;
        if (active && buttonWrapRef.current?.contains(active)) {
          (active as HTMLElement).blur();
        }
        return;
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        buttonWrapRef.current?.contains(document.activeElement)
      ) {
        hide();
        return;
      }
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
        const panelViewport = containerRef.current?.closest('[data-slot="scroll-area-viewport"]');
        const documentLevelFocus =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          Boolean(panelViewport && active === panelViewport);
        if (documentLevelFocus) {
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

  const handleAdd = () => {
    const snapshot = snapshotRef.current ?? floating;
    if (!snapshot) return;
    if (snapshot.identity !== identityRef.current) {
      hide();
      clearSelection();
      return;
    }
    if (!onAddQuote(snapshot.text)) {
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
        {content.trim() ? (
          <MarkdownContent content={content} reading />
        ) : (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <p className="text-xs text-muted-foreground">plan.md 为空</p>
            {onEdit && !disabled && (
              <Button type="button" size="xs" variant="outline" onClick={onEdit}>
                编辑
              </Button>
            )}
          </div>
        )}
      </div>
      {floating &&
        createPortal(
          <div
            ref={buttonWrapRef}
            className="fixed z-50"
            style={{ left: floating.left, top: floating.top }}
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="default"
                    data-testid="plan-quote-add-btn"
                    aria-label="引用到 Composer"
                    title="引用到 Composer"
                    className="border-brand bg-brand text-brand-foreground hover:bg-brand/90"
                    onPointerDown={(event) => event.preventDefault()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleAdd}
                  >
                    <Quote aria-hidden="true" className="size-4 opacity-100" />
                  </Button>
                }
              />
              <TooltipPopup side="top" sideOffset={6}>
                引用到 Composer
              </TooltipPopup>
            </Tooltip>
          </div>,
          document.body,
        )}
    </>
  );
}
