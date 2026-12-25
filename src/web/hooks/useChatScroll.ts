import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  computeReadingRestoreScrollTop,
  type ReadingScrollPosition,
  type ScrollIntentState,
} from "../stores/chatScrollStore.ts";

export const SHOW_JUMP_DISTANCE = 80;
export const BOTTOM_TOLERANCE = 1; // scrollTop can be fractional, unlike dimensions.
export const TURN_TOP_OFFSET = 24; // Matches MessageFeed's py-6 top breathing room.
export const MAX_ANCHORED_USER_HEIGHT_RATIO = 0.65;

export function getViewportBottom(el: Pick<HTMLElement, "scrollHeight" | "clientHeight">): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

function findScrollItemElement(content: HTMLElement, key: string): HTMLElement | null {
  for (let i = 0; i < content.children.length; i++) {
    const child = content.children[i] as HTMLElement;
    if (child.dataset?.scrollItemKey === key) {
      return child;
    }
  }
  return null;
}

function captureReadingPosition(viewport: HTMLElement, content: HTMLElement | null): ReadingScrollPosition {
  if (!content) {
    return {
      anchorItemKey: null,
      offsetFromViewportTop: 0,
      anchorItemHeight: null,
      scrollTop: viewport.scrollTop,
    };
  }
  const viewportTop = viewport.getBoundingClientRect().top;
  let lastKey: string | null = null;
  let lastOffset = 0;
  let lastHeight: number | null = null;

  for (let i = 0; i < content.children.length; i++) {
    const child = content.children[i] as HTMLElement;
    const key = child.dataset?.scrollItemKey;
    if (!key) continue;
    const rect = child.getBoundingClientRect();
    const offset = rect.top - viewportTop;
    lastKey = key;
    lastOffset = offset;
    lastHeight = rect.height;
    if (rect.bottom > viewportTop + 1) {
      return {
        anchorItemKey: key,
        offsetFromViewportTop: offset,
        anchorItemHeight: rect.height,
        scrollTop: viewport.scrollTop,
      };
    }
  }

  return {
    anchorItemKey: lastKey,
    offsetFromViewportTop: lastOffset,
    anchorItemHeight: lastHeight,
    scrollTop: viewport.scrollTop,
  };
}

export interface TurnTopAnchorLayout {
  targetTop: number;
  spacerHeight: number;
}

export function computeTurnTopAnchorLayout(input: {
  userTop: number;
  userHeight: number;
  viewportHeight: number;
  realContentHeight: number;
  offset?: number;
  maxUserHeightRatio?: number;
}): TurnTopAnchorLayout {
  const {
    userTop,
    userHeight,
    viewportHeight,
    realContentHeight,
    offset = TURN_TOP_OFFSET,
    maxUserHeightRatio = MAX_ANCHORED_USER_HEIGHT_RATIO,
  } = input;

  if (viewportHeight <= 0) {
    return { targetTop: 0, spacerHeight: 0 };
  }

  const topAligned = userTop - offset;
  const maxVisibleUserBottom = Math.floor(viewportHeight * maxUserHeightRatio);
  const bottomGuard = userTop + userHeight - maxVisibleUserBottom;
  const targetTop = Math.max(0, Math.round(Math.max(topAligned, bottomGuard)));

  const spacerHeight =
    targetTop > 0
      ? Math.max(0, Math.ceil(targetTop + viewportHeight - realContentHeight))
      : 0;

  return { targetTop, spacerHeight };
}

export interface ChatScrollController {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  spacerRef: React.RefObject<HTMLDivElement | null>;
  showScrollToBottom: boolean;
  onScroll: () => void;
  scrollToBottom: () => void;
  scrollToElement: (
    targetEl: HTMLElement,
    options?: { offset?: number; behavior?: ScrollBehavior },
  ) => boolean;
  scrollToTurnTop: (
    targetEl: HTMLElement,
    options?: { behavior?: ScrollBehavior },
  ) => void;
  adoptTurnAnchor: (targetEl: HTMLElement) => boolean;
  clearTurnAnchor: () => void;
  restoreBottom: () => void;
  restoreTurnTop: (targetEl: HTMLElement) => void;
  restoreReadingPosition: (saved: ReadingScrollPosition, spacerAnchorEl?: HTMLElement | null) => void;
}

export function useChatScroll({
  active,
  onStateChange,
}: {
  active: boolean;
  onStateChange?: (state: ScrollIntentState) => void;
}): ChatScrollController {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  const followBottomRef = useRef(true);
  const jumpTargetRef = useRef<number | null>(null);
  const elementJumpRef = useRef<{
    targetTop: number;
    instant: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const restoreGuardRef = useRef<{
    expectedTop: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const turnAnchorRef = useRef<{
    element: HTMLElement;
    pinned: boolean;
    lastTargetTop: number;
  } | null>(null);
  const spacerHeightRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const emitState = useCallback((state: ScrollIntentState) => {
    onStateChangeRef.current?.(state);
  }, []);

  const emitCurrentViewportState = useCallback(
    (el: HTMLElement) => {
      if (followBottomRef.current) {
        emitState({ mode: "bottom" });
      } else if (turnAnchorRef.current?.pinned) {
        emitState({ mode: "turn-top" });
      } else {
        const content = contentRef.current;
        const realBottom =
          spacerHeightRef.current > 0 && content
            ? Math.max(0, content.offsetHeight - el.clientHeight)
            : getViewportBottom(el);
        const needsSpacer =
          turnAnchorRef.current !== null &&
          spacerHeightRef.current > 0 &&
          el.scrollTop > realBottom + BOTTOM_TOLERANCE;
        emitState({
          mode: "reading",
          needsSpacer,
          ...captureReadingPosition(el, content),
        });
      }
    },
    [emitState],
  );

  const applySpacerHeight = useCallback((height: number) => {
    const next = Math.max(0, Math.ceil(height));
    const spacer = spacerRef.current;
    if (spacerHeightRef.current === next && (!spacer || spacer.style.height === `${next}px`)) {
      return;
    }
    spacerHeightRef.current = next;
    if (spacer) {
      spacer.style.height = next > 0 ? `${next}px` : "0px";
    }
  }, []);

  const getRealViewportBottom = useCallback((el: HTMLElement): number => {
    const content = contentRef.current;
    if (spacerHeightRef.current > 0 && content) {
      return Math.max(0, content.offsetHeight - el.clientHeight);
    }
    return getViewportBottom(el);
  }, []);

  const clearElementJump = useCallback(() => {
    if (elementJumpRef.current?.timer) {
      clearTimeout(elementJumpRef.current.timer);
    }
    elementJumpRef.current = null;
  }, []);

  const clearRestoreGuard = useCallback(() => {
    if (restoreGuardRef.current?.timer) {
      clearTimeout(restoreGuardRef.current.timer);
    }
    restoreGuardRef.current = null;
  }, []);

  const armRestoreGuard = useCallback(
    (expectedTop: number) => {
      clearRestoreGuard();
      const timer = setTimeout(() => {
        restoreGuardRef.current = null;
      }, 150);
      restoreGuardRef.current = { expectedTop, timer };
    },
    [clearRestoreGuard],
  );

  const clearTurnAnchor = useCallback(() => {
    clearRestoreGuard();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    const el = viewportRef.current;
    if (el) {
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
      emitCurrentViewportState(el);
    }
  }, [applySpacerHeight, clearRestoreGuard, emitCurrentViewportState, getRealViewportBottom]);

  const pinToBottom = useCallback((el: HTMLElement, bottom: number) => {
    clearElementJump();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    const wasJumping = jumpTargetRef.current !== null;
    jumpTargetRef.current = null;
    const clampedBottom = Math.min(bottom, getViewportBottom(el));
    if (wasJumping || el.scrollTop !== clampedBottom) {
      el.scrollTo({ top: clampedBottom, behavior: "instant" });
    }
    // A queued scroll event might include both this jump and a subsequent manual scroll.
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
    setShowScrollToBottom(false);
  }, [applySpacerHeight, clearElementJump]);

  const startElementScroll = useCallback(
    (el: HTMLElement, targetTop: number, behavior: ScrollBehavior) => {
      clearElementJump();
      const instant = behavior === "instant";
      const timer = setTimeout(() => {
        elementJumpRef.current = null;
      }, instant ? 120 : 1200);
      elementJumpRef.current = { targetTop, instant, timer };
      el.scrollTo({ top: targetTop, behavior });
      if (instant) {
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
      }
    },
    [clearElementJump],
  );

  const syncTurnAnchorLayout = useCallback(
    (options?: { scrollMode?: "none" | "compensate" | "scroll"; behavior?: ScrollBehavior }) => {
      const anchor = turnAnchorRef.current;
      const el = viewportRef.current;
      const content = contentRef.current;
      if (!anchor || !el || !content) return;
      if (!anchor.element.isConnected) return;

      const contentRect = content.getBoundingClientRect();
      const elemRect = anchor.element.getBoundingClientRect();
      const layout = computeTurnTopAnchorLayout({
        userTop: elemRect.top - contentRect.top,
        userHeight: elemRect.height,
        viewportHeight: el.clientHeight,
        realContentHeight: content.offsetHeight,
      });

      applySpacerHeight(layout.spacerHeight);

      const scrollMode = options?.scrollMode ?? "compensate";
      const targetChanged = Math.abs(layout.targetTop - anchor.lastTargetTop) > BOTTOM_TOLERANCE;
      anchor.lastTargetTop = layout.targetTop;

      if (scrollMode === "scroll") {
        const prefersReducedMotion =
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const behavior: ScrollBehavior =
          options?.behavior ?? (prefersReducedMotion ? "instant" : "smooth");
        const bottom = getViewportBottom(el);
        const clampedTarget = Math.max(0, Math.min(bottom, layout.targetTop));
        if (Math.abs(clampedTarget - el.scrollTop) > BOTTOM_TOLERANCE) {
          startElementScroll(el, clampedTarget, behavior);
          if (behavior === "instant") {
            anchor.lastTargetTop = el.scrollTop;
          }
        } else {
          clearElementJump();
          anchor.lastTargetTop = el.scrollTop;
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
        }
      } else if (scrollMode === "compensate" && anchor.pinned) {
        // Content above or below the anchored turn resized (e.g., previous turn's ExecutionSteps
        // collapsed or live-run-stream settled slightly shorter and clamped scrollTop):
        // keep the newly sent turn glued to the top without re-enabling followBottom.
        const bottom = getViewportBottom(el);
        const clampedTarget = Math.max(0, Math.min(bottom, layout.targetTop));
        const needsScroll = targetChanged || Math.abs(clampedTarget - el.scrollTop) > BOTTOM_TOLERANCE;
        if (needsScroll) {
          if (elementJumpRef.current !== null && !elementJumpRef.current.instant) {
            startElementScroll(el, clampedTarget, "smooth");
          } else if (Math.abs(clampedTarget - el.scrollTop) > BOTTOM_TOLERANCE) {
            el.scrollTo({ top: clampedTarget, behavior: "instant" });
            anchor.lastTargetTop = el.scrollTop;
            lastScrollTopRef.current = el.scrollTop;
            lastScrollHeightRef.current = el.scrollHeight;
          }
        }
      }

      if (!anchor.pinned && layout.spacerHeight === 0) {
        turnAnchorRef.current = null;
      }

      if (el.scrollHeight > lastScrollHeightRef.current) {
        lastScrollHeightRef.current = el.scrollHeight;
      }
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
    },
    [applySpacerHeight, clearElementJump, getRealViewportBottom, startElementScroll],
  );

  const onScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    const movedUp = top < prevTop;
    const shrank = el.scrollHeight < lastScrollHeightRef.current;
    lastScrollTopRef.current = top;
    lastScrollHeightRef.current = el.scrollHeight;
    const distance = getViewportBottom(el) - top;
    const realDistance = getRealViewportBottom(el) - top;

    // Ignore the queued async scroll echo produced by an instant task-switch restore,
    // while immediately releasing the guard if the user/script actually moved elsewhere.
    const activeRestoreGuard = restoreGuardRef.current;
    if (activeRestoreGuard !== null) {
      clearRestoreGuard();
      if (Math.abs(top - activeRestoreGuard.expectedTop) <= BOTTOM_TOLERANCE) {
        setShowScrollToBottom(realDistance > SHOW_JUMP_DISTANCE);
        return;
      }
    }

    // A programmatic jump to a specific turn must never re-enable auto-follow even if clamped at the bottom.
    const activeElementJump = elementJumpRef.current;
    if (activeElementJump !== null) {
      followBottomRef.current = false;
      if (
        activeElementJump.instant &&
        Math.abs(top - activeElementJump.targetTop) <= BOTTOM_TOLERANCE
      ) {
        clearElementJump();
      }
      setShowScrollToBottom(realDistance > SHOW_JUMP_DISTANCE);
      return;
    }

    if (
      turnAnchorRef.current?.pinned &&
      !shrank &&
      Math.abs(top - turnAnchorRef.current.lastTargetTop) > BOTTOM_TOLERANCE
    ) {
      turnAnchorRef.current.pinned = false;
    }

    if (
      distance <= BOTTOM_TOLERANCE &&
      spacerHeightRef.current === 0 &&
      !turnAnchorRef.current?.pinned
    ) {
      // Never treat a browser scrollTop clamp caused by shrinking content height
      // as the user intentionally scrolling back to the bottom.
      if (!movedUp && (!shrank || top > prevTop)) {
        jumpTargetRef.current = null;
        followBottomRef.current = true;
      }
    } else if (movedUp) {
      jumpTargetRef.current = null;
      followBottomRef.current = false;
    } else if (jumpTargetRef.current !== null) {
      return;
    }
    setShowScrollToBottom(realDistance > SHOW_JUMP_DISTANCE);
    emitCurrentViewportState(el);
  }, [clearElementJump, clearRestoreGuard, emitCurrentViewportState, getRealViewportBottom]);

  const handleViewportResize = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (turnAnchorRef.current) {
      syncTurnAnchorLayout({ scrollMode: "compensate" });
      return;
    }
    // Keep the high-water mark so a subsequent scroll event caused by height shrink still detects `shrank`.
    if (el.scrollHeight > lastScrollHeightRef.current) {
      lastScrollHeightRef.current = el.scrollHeight;
    }
    const bottom = getViewportBottom(el);
    if (followBottomRef.current) {
      // Let an explicit jump finish unless layout invalidated its destination.
      if (jumpTargetRef.current !== bottom) pinToBottom(el, bottom);
    } else {
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [getRealViewportBottom, pinToBottom, syncTurnAnchorLayout]);

  const handleJumpEnd = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (elementJumpRef.current !== null) {
      clearElementJump();
      followBottomRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
      emitCurrentViewportState(el);
      return;
    }
    const target = jumpTargetRef.current;
    if (target === null) return;
    const bottom = getViewportBottom(el);
    if (el.scrollTop >= Math.min(target, bottom) - BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
      emitState({ mode: "bottom" });
    } else {
      // Native input can interrupt the smooth jump without moving upward.
      jumpTargetRef.current = null;
      followBottomRef.current = false;
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
      emitCurrentViewportState(el);
    }
  }, [clearElementJump, emitCurrentViewportState, emitState, getRealViewportBottom, pinToBottom]);

  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    clearRestoreGuard();
    clearElementJump();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    const bottom = getViewportBottom(el);
    followBottomRef.current = true;
    lastScrollTopRef.current = el.scrollTop;
    emitState({ mode: "bottom" });
    if (bottom - el.scrollTop <= BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      jumpTargetRef.current = bottom;
      setShowScrollToBottom(false);
      el.scrollTo({ top: bottom, behavior: "smooth" });
    }
  }, [applySpacerHeight, clearElementJump, clearRestoreGuard, emitState, pinToBottom]);

  const scrollToElement = useCallback(
    (
      targetEl: HTMLElement,
      options?: { offset?: number; behavior?: ScrollBehavior },
    ): boolean => {
      const el = viewportRef.current;
      if (!el) return false;
      clearRestoreGuard();
      clearElementJump();
      const offset = options?.offset ?? 20;
      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const behavior: ScrollBehavior =
        options?.behavior ?? (prefersReducedMotion ? "instant" : "smooth");
      const targetRect = targetEl.getBoundingClientRect();
      const viewportRect = el.getBoundingClientRect();
      const rawTargetTop = el.scrollTop + (targetRect.top - viewportRect.top) - offset;

      // Release an active bottom spacer when jumping to an earlier turn where the spacer is offscreen,
      // so TurnRail jumps never distort bottom clamping on historical turns.
      if (turnAnchorRef.current) {
        turnAnchorRef.current.pinned = false;
        const realBottom = getRealViewportBottom(el);
        if (rawTargetTop <= realBottom + BOTTOM_TOLERANCE) {
          turnAnchorRef.current = null;
          applySpacerHeight(0);
        }
      }

      const bottom = getViewportBottom(el);
      const targetTop = Math.max(0, Math.min(bottom, rawTargetTop));
      followBottomRef.current = false;
      jumpTargetRef.current = null;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(getRealViewportBottom(el) - targetTop > SHOW_JUMP_DISTANCE);

      const willMove = Math.abs(targetTop - el.scrollTop) > BOTTOM_TOLERANCE;
      if (willMove) {
        startElementScroll(el, targetTop, behavior);
        if (behavior === "instant") {
          setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
        }
      }

      const itemKey = targetEl.dataset?.scrollItemKey ?? null;
      emitState({
        mode: "reading",
        needsSpacer:
          turnAnchorRef.current !== null &&
          spacerHeightRef.current > 0 &&
          targetTop > getRealViewportBottom(el) + BOTTOM_TOLERANCE,
        anchorItemKey: itemKey,
        offsetFromViewportTop: offset + (rawTargetTop - targetTop),
        anchorItemHeight: targetRect.height,
        scrollTop: targetTop,
      });
      return willMove;
    },
    [applySpacerHeight, clearElementJump, clearRestoreGuard, emitState, getRealViewportBottom, startElementScroll],
  );

  const scrollToTurnTop = useCallback(
    (targetEl: HTMLElement, options?: { behavior?: ScrollBehavior }) => {
      const el = viewportRef.current;
      if (!el) return;
      clearRestoreGuard();
      clearElementJump();
      followBottomRef.current = false;
      jumpTargetRef.current = null;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      turnAnchorRef.current = {
        element: targetEl,
        pinned: true,
        lastTargetTop: -1,
      };
      syncTurnAnchorLayout({ scrollMode: "scroll", behavior: options?.behavior });
      emitState({ mode: "turn-top" });
    },
    [clearElementJump, clearRestoreGuard, emitState, syncTurnAnchorLayout],
  );

  const adoptTurnAnchor = useCallback(
    (targetEl: HTMLElement): boolean => {
      if (!turnAnchorRef.current) return false;
      turnAnchorRef.current.element = targetEl;
      syncTurnAnchorLayout({ scrollMode: "compensate" });
      return Boolean(turnAnchorRef.current?.pinned);
    },
    [syncTurnAnchorLayout],
  );

  const restoreBottom = useCallback(() => {
    clearRestoreGuard();
    clearElementJump();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    followBottomRef.current = true;
    const el = viewportRef.current;
    if (!el) return;
    pinToBottom(el, getViewportBottom(el));
    armRestoreGuard(el.scrollTop);
  }, [applySpacerHeight, armRestoreGuard, clearElementJump, clearRestoreGuard, pinToBottom]);

  const restoreTurnTop = useCallback(
    (targetEl: HTMLElement) => {
      const el = viewportRef.current;
      if (!el) return;
      clearRestoreGuard();
      clearElementJump();
      followBottomRef.current = false;
      jumpTargetRef.current = null;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      turnAnchorRef.current = {
        element: targetEl,
        pinned: true,
        lastTargetTop: -1,
      };
      syncTurnAnchorLayout({ scrollMode: "scroll", behavior: "instant" });
      // Replace the short elementJump with restoreGuard so an immediate user/test scroll
      // is never swallowed, while the browser's async echo for `el.scrollTop` is ignored.
      clearElementJump();
      armRestoreGuard(el.scrollTop);
    },
    [armRestoreGuard, clearElementJump, clearRestoreGuard, syncTurnAnchorLayout],
  );

  const restoreReadingPosition = useCallback(
    (saved: ReadingScrollPosition, spacerAnchorEl?: HTMLElement | null) => {
      const el = viewportRef.current;
      if (!el) return;
      clearRestoreGuard();
      clearElementJump();
      turnAnchorRef.current = null;
      applySpacerHeight(0);
      jumpTargetRef.current = null;

      const content = contentRef.current;
      if (spacerAnchorEl && content && spacerAnchorEl.isConnected) {
        const contentRect = content.getBoundingClientRect();
        const elemRect = spacerAnchorEl.getBoundingClientRect();
        const layout = computeTurnTopAnchorLayout({
          userTop: elemRect.top - contentRect.top,
          userHeight: elemRect.height,
          viewportHeight: el.clientHeight,
          realContentHeight: content.offsetHeight,
        });
        if (layout.spacerHeight > 0) {
          turnAnchorRef.current = {
            element: spacerAnchorEl,
            pinned: false,
            lastTargetTop: layout.targetTop,
          };
          applySpacerHeight(layout.spacerHeight);
        }
      }

      const anchorEl =
        saved.anchorItemKey && content ? findScrollItemElement(content, saved.anchorItemKey) : null;
      const anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : null;
      const bottom = getViewportBottom(el);
      const targetTop = computeReadingRestoreScrollTop({
        currentScrollTop: el.scrollTop,
        viewportTop: el.getBoundingClientRect().top,
        viewportBottom: bottom,
        anchorItemTop: anchorRect ? anchorRect.top : null,
        anchorItemHeight: anchorRect ? anchorRect.height : null,
        savedItemHeight: saved.anchorItemHeight,
        savedOffsetFromViewportTop: saved.offsetFromViewportTop,
        fallbackScrollTop: saved.scrollTop,
      });

      // Drop the transient spacer if the restored position now fits inside real content
      // (for example, the reply grew while the user was away).
      if (turnAnchorRef.current && targetTop <= getRealViewportBottom(el) + BOTTOM_TOLERANCE) {
        turnAnchorRef.current = null;
        applySpacerHeight(0);
      }

      const finalBottom = getViewportBottom(el);
      const clampedTargetTop = Math.max(0, Math.min(finalBottom, targetTop));
      followBottomRef.current = !anchorEl && spacerHeightRef.current === 0 && finalBottom - clampedTargetTop <= BOTTOM_TOLERANCE;
      el.scrollTo({ top: clampedTargetTop, behavior: "instant" });
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      armRestoreGuard(el.scrollTop);
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
    },
    [applySpacerHeight, armRestoreGuard, clearElementJump, clearRestoreGuard, getRealViewportBottom],
  );

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const handleManualInterrupt = (event: Event) => {
      clearRestoreGuard();
      if (elementJumpRef.current !== null) {
        clearElementJump();
      }
      if (turnAnchorRef.current) {
        turnAnchorRef.current.pinned = false;
      }
      if (event.type === "wheel" && (event as WheelEvent).deltaY < 0) {
        jumpTargetRef.current = null;
        followBottomRef.current = false;
      }
    };
    const observer = new ResizeObserver(handleViewportResize);
    observer.observe(content);
    observer.observe(el);
    el.addEventListener("scrollend", handleJumpEnd);
    el.addEventListener("wheel", handleManualInterrupt, { passive: true });
    el.addEventListener("touchstart", handleManualInterrupt, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scrollend", handleJumpEnd);
      el.removeEventListener("wheel", handleManualInterrupt);
      el.removeEventListener("touchstart", handleManualInterrupt);
      clearElementJump();
      clearRestoreGuard();
    };
  }, [active, clearElementJump, clearRestoreGuard, handleViewportResize, handleJumpEnd]);

  return {
    viewportRef,
    contentRef,
    spacerRef,
    showScrollToBottom,
    onScroll,
    scrollToBottom,
    scrollToElement,
    scrollToTurnTop,
    adoptTurnAnchor,
    clearTurnAnchor,
    restoreBottom,
    restoreTurnTop,
    restoreReadingPosition,
  };
}
