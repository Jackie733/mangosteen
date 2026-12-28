import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CornerDownRight, Quote, Send, X } from "lucide-react";
import { Button } from "../../ui/button.tsx";

interface FloatingSelection {
  text: string;
  anchorX: number;
  top: number;
  bottom: number;
  identity: string;
}

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "TR",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BLOCKQUOTE",
  "PRE",
  "UL",
  "OL",
  "TABLE",
  "SECTION",
  "ARTICLE",
]);

function isIgnoredElement(el: Element): boolean {
  if (el.tagName === "BUTTON") return true;
  if (el.hasAttribute("data-plan-quote-ignore")) return true;
  if (el.hasAttribute("data-selection-island-ignore")) return true;
  if (el.closest("[data-plan-quote-ignore], [data-selection-island-ignore]")) return true;
  if (el.classList.contains("console-msg-code-head")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  return false;
}

function isEditableNode(node: Node | null): boolean {
  if (!node) return false;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el) return false;
  return Boolean(el.closest("input, textarea, select, [contenteditable='true']"));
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

function matchesScope(node: Node, container: HTMLElement, scopeSelector?: string): boolean {
  if (!container.contains(node)) return false;
  if (!scopeSelector) return true;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el) return false;
  const match = el.closest(scopeSelector);
  return Boolean(match && container.contains(match));
}

export interface SelectionIslandProps {
  containerRef: React.RefObject<HTMLElement | null>;
  /** Binds transient selections to the current project/task/content identity. */
  identity: string;
  disabled?: boolean;
  /** Restricts selection capture to descendants matching this selector inside containerRef. */
  scopeSelector?: string;
  /** Test ID for the primary quote button (e.g. "plan-quote-add-btn"). */
  quoteButtonTestId?: string;
  /** Test ID for the floating island root. */
  testId?: string;
  /** Primary action: quote selection to Composer. Return false to keep island open. */
  onQuote: (text: string) => boolean;
  /** Secondary morph action: ask follow-up about the selected text. Return false to keep island open. */
  onAsk?: (quoteText: string, question: string) => boolean;
}

export function SelectionIsland({
  containerRef,
  identity,
  disabled = false,
  scopeSelector,
  quoteButtonTestId = "selection-island-quote-btn",
  testId = "selection-island",
  onQuote,
  onAsk,
}: SelectionIslandProps) {
  const islandRef = useRef<HTMLDivElement>(null);
  const askInputRef = useRef<HTMLInputElement>(null);
  const snapshotRef = useRef<FloatingSelection | null>(null);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const pointerDownRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const sourceRef = useRef<"pointer" | "keyboard" | null>(null);

  const [floating, setFloating] = useState<FloatingSelection | null>(null);
  const [mode, setMode] = useState<"actions" | "ask">("actions");
  const [question, setQuestion] = useState("");

  const floatingRef = useRef<FloatingSelection | null>(null);
  floatingRef.current = floating;
  const modeRef = useRef<"actions" | "ask">("actions");
  modeRef.current = mode;

  const hide = useCallback(() => {
    snapshotRef.current = null;
    floatingRef.current = null;
    sourceRef.current = null;
    modeRef.current = "actions";
    setFloating(null);
    setMode("actions");
    setQuestion("");
  }, []);

  const clearSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
  }, []);

  const capture = useCallback(() => {
    const container = containerRef.current;
    if (!container || disabled) return;
    if (modeRef.current === "ask") return;
    const active = document.activeElement;
    if (active && islandRef.current?.contains(active)) return;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount !== 1) {
      hide();
      return;
    }
    const range = sel.getRangeAt(0);
    if (
      range.collapsed ||
      isEditableNode(range.startContainer) ||
      isEditableNode(range.endContainer) ||
      !matchesScope(range.startContainer, container, scopeSelector) ||
      !matchesScope(range.endContainer, container, scopeSelector)
    ) {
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
      // Fall back to bounding rect.
    }

    const next: FloatingSelection = {
      text,
      anchorX: visualRect.left + visualRect.width / 2,
      top: visualRect.top,
      bottom: Math.max(rect.bottom, visualRect.bottom),
      identity: identityRef.current,
    };
    snapshotRef.current = next;
    setFloating(next);
  }, [containerRef, disabled, scopeSelector, hide]);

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
    if (mode === "ask") {
      window.requestAnimationFrame(() => {
        askInputRef.current?.focus({ preventScroll: true });
      });
    }
  }, [mode]);

  useEffect(() => {
    const onSelectionChange = () => {
      if (modeRef.current === "ask") return;
      const active = document.activeElement;
      if (active && islandRef.current?.contains(active)) return;
      if (pointerDownRef.current) return;
      scheduleCapture();
    };
    const onScroll = (event: Event) => {
      const container = containerRef.current;
      const target = event.target;
      if (
        target === window ||
        target === document ||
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
          event.stopPropagation();
        }
        hide();
        clearSelection();
        return;
      }
      if (modeRef.current === "ask") return;
      if (event.key.startsWith("Arrow") && event.shiftKey) {
        sourceRef.current = "keyboard";
        const active = document.activeElement;
        if (active && islandRef.current?.contains(active)) {
          (active as HTMLElement).blur();
        }
        return;
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        islandRef.current?.contains(document.activeElement)
      ) {
        const buttons = Array.from(islandRef.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        if (buttons.length > 0 && document.activeElement === buttons[buttons.length - 1]) {
          hide();
        }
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
        !islandRef.current?.contains(document.activeElement)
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
          const button = islandRef.current?.querySelector<HTMLButtonElement>("button");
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
      if (islandRef.current?.contains(target)) return;
      if (modeRef.current === "ask") {
        hide();
        return;
      }
      if (containerRef.current?.contains(target)) {
        pointerDownRef.current = true;
        sourceRef.current = "pointer";
        return;
      }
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
  }, [containerRef, capture, scheduleCapture, hide, clearSelection]);

  const handleQuote = () => {
    const snapshot = snapshotRef.current ?? floating;
    if (!snapshot) return;
    if (snapshot.identity !== identityRef.current) {
      hide();
      clearSelection();
      return;
    }
    if (!onQuote(snapshot.text)) {
      return;
    }
    hide();
    clearSelection();
    document.getElementById("mgs-composer-input")?.focus({ preventScroll: true });
  };

  const handleAskSubmit = () => {
    const snapshot = snapshotRef.current ?? floating;
    if (!snapshot) return;
    if (snapshot.identity !== identityRef.current) {
      hide();
      clearSelection();
      return;
    }
    const cleanQuestion = question.trim();
    const ok = onAsk ? onAsk(snapshot.text, cleanQuestion) : onQuote(snapshot.text);
    if (!ok) return;
    hide();
    clearSelection();
    document.getElementById("mgs-composer-input")?.focus({ preventScroll: true });
  };

  if (!floating || typeof document === "undefined") return null;

  const isAsk = mode === "ask";
  const estimatedWidth = isAsk ? 344 : onAsk ? 228 : 122;
  const estimatedHeight = isAsk ? 76 : 36;
  const left = clamp(
    floating.anchorX - estimatedWidth / 2,
    8,
    window.innerWidth - estimatedWidth - 8,
  );
  let top = floating.top - estimatedHeight - 8;
  if (top < 8) top = floating.bottom + 8;
  top = clamp(top, 8, window.innerHeight - estimatedHeight - 8);

  const previewSnippet =
    floating.text.length > 72 ? `${floating.text.slice(0, 72).replace(/\s+/g, " ")}…` : floating.text.replace(/\s+/g, " ");

  return createPortal(
    <div
      ref={islandRef}
      data-testid={testId}
      data-popup-open="true"
      data-island-mode={mode}
      role="toolbar"
      aria-label="选区操作浮岛"
      className="selection-island fixed z-[var(--z-popover)] border border-border bg-[var(--surface-floating)] text-foreground shadow-[var(--elev-3)]"
      style={{
        left,
        top,
        borderRadius: isAsk ? 14 : 999,
        width: isAsk ? "min(344px, calc(100vw - 16px))" : "auto",
      }}
    >
      {!isAsk ? (
        <div className="flex items-center gap-0.5 p-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid={quoteButtonTestId}
            aria-label="引用到输入框"
            title="引用到输入框"
            className="h-7 rounded-full px-2.5 text-xs font-medium text-foreground hover:bg-brand-soft hover:text-brand"
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleQuote}
          >
            <Quote aria-hidden="true" className="size-3.5 text-brand" />
            <span>引用到输入框</span>
          </Button>
          {onAsk && (
            <>
              <span aria-hidden="true" className="h-3.5 w-px bg-border" />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="selection-island-ask-btn"
                aria-label="直接追问此段"
                title="直接追问此段"
                className="h-7 rounded-full px-2.5 text-xs font-medium text-foreground hover:bg-accent"
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  modeRef.current = "ask";
                  setMode("ask");
                }}
              >
                <CornerDownRight aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span>直接追问此段</span>
              </Button>
            </>
          )}
        </div>
      ) : (
        <form
          className="flex flex-col gap-1.5 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            handleAskSubmit();
          }}
        >
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="min-w-0 flex-1 truncate border-l-2 border-brand pl-2 text-[11px] text-muted-foreground">
              {previewSnippet}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭追问"
              className="size-5 shrink-0 text-muted-foreground"
              onClick={() => {
                hide();
                clearSelection();
              }}
            >
              <X aria-hidden="true" className="size-3" />
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              ref={askInputRef}
              type="text"
              data-testid="selection-island-ask-input"
              aria-label="追问此段内容"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  hide();
                  clearSelection();
                }
              }}
              placeholder="针对此段追问，Enter 填入输入框…"
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-brand focus:outline-none"
            />
            <Button
              type="submit"
              size="xs"
              data-testid="selection-island-ask-submit"
              className="h-7 shrink-0 bg-brand px-2.5 text-xs text-brand-foreground hover:bg-brand/90"
            >
              <Send aria-hidden="true" className="size-3" />
              <span>追问</span>
            </Button>
          </div>
        </form>
      )}
    </div>,
    document.body,
  );
}
