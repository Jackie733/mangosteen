import { useCallback, useLayoutEffect, useRef, useState } from "react";

export const SHOW_JUMP_DISTANCE = 80;
export const BOTTOM_TOLERANCE = 1; // scrollTop can be fractional, unlike dimensions.
export const TURN_TOP_OFFSET = 24; // Matches MessageFeed's py-6 top breathing room.
export const MAX_ANCHORED_USER_HEIGHT_RATIO = 0.65;

export function getViewportBottom(el: Pick<HTMLElement, "scrollHeight" | "clientHeight">): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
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
  adoptTurnAnchor: (targetEl: HTMLElement) => void;
  clearTurnAnchor: () => void;
}

export function useChatScroll({
  resetKey,
  active,
}: {
  resetKey: string | null;
  active: boolean;
}): ChatScrollController {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);
  const followBottomRef = useRef(true);
  const jumpTargetRef = useRef<number | null>(null);
  const elementJumpRef = useRef<{
    targetTop: number;
    instant: boolean;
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

  const clearTurnAnchor = useCallback(() => {
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    const el = viewportRef.current;
    if (el) {
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [applySpacerHeight, getRealViewportBottom]);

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
        } else {
          clearElementJump();
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
        }
      } else if (scrollMode === "compensate" && anchor.pinned && targetChanged) {
        // Content above the anchored turn resized (e.g., previous turn's ExecutionSteps auto-collapsed):
        // keep the newly sent turn glued to the top without re-enabling followBottom.
        const bottom = getViewportBottom(el);
        const clampedTarget = Math.max(0, Math.min(bottom, layout.targetTop));
        if (elementJumpRef.current !== null && !elementJumpRef.current.instant) {
          startElementScroll(el, clampedTarget, "smooth");
        } else if (Math.abs(clampedTarget - el.scrollTop) > BOTTOM_TOLERANCE) {
          el.scrollTo({ top: clampedTarget, behavior: "instant" });
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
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

    if (turnAnchorRef.current?.pinned && Math.abs(top - turnAnchorRef.current.lastTargetTop) > BOTTOM_TOLERANCE) {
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
  }, [clearElementJump, getRealViewportBottom]);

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
      return;
    }
    const target = jumpTargetRef.current;
    if (target === null) return;
    const bottom = getViewportBottom(el);
    if (el.scrollTop >= Math.min(target, bottom) - BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      // Native input can interrupt the smooth jump without moving upward.
      jumpTargetRef.current = null;
      followBottomRef.current = false;
      setShowScrollToBottom(getRealViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [clearElementJump, getRealViewportBottom, pinToBottom]);

  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    clearElementJump();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    const bottom = getViewportBottom(el);
    followBottomRef.current = true;
    lastScrollTopRef.current = el.scrollTop;
    if (bottom - el.scrollTop <= BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      jumpTargetRef.current = bottom;
      setShowScrollToBottom(false);
      el.scrollTo({ top: bottom, behavior: "smooth" });
    }
  }, [applySpacerHeight, clearElementJump, pinToBottom]);

  const scrollToElement = useCallback(
    (
      targetEl: HTMLElement,
      options?: { offset?: number; behavior?: ScrollBehavior },
    ): boolean => {
      const el = viewportRef.current;
      if (!el) return false;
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
      return willMove;
    },
    [applySpacerHeight, clearElementJump, getRealViewportBottom, startElementScroll],
  );

  const scrollToTurnTop = useCallback(
    (targetEl: HTMLElement, options?: { behavior?: ScrollBehavior }) => {
      const el = viewportRef.current;
      if (!el) return;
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
    },
    [clearElementJump, syncTurnAnchorLayout],
  );

  const adoptTurnAnchor = useCallback(
    (targetEl: HTMLElement) => {
      if (!turnAnchorRef.current) return;
      turnAnchorRef.current.element = targetEl;
      syncTurnAnchorLayout({ scrollMode: "compensate" });
    },
    [syncTurnAnchorLayout],
  );

  // Jump to the newest content when the task changes: cached conversations reuse the same
  // viewport node, so scrollTop would otherwise carry over to the incoming task.
  useLayoutEffect(() => {
    clearElementJump();
    turnAnchorRef.current = null;
    applySpacerHeight(0);
    followBottomRef.current = true;
    const el = viewportRef.current;
    if (el) pinToBottom(el, getViewportBottom(el));
  }, [resetKey, active, applySpacerHeight, clearElementJump, pinToBottom]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const handleManualInterrupt = (event: Event) => {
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
    };
  }, [active, clearElementJump, handleViewportResize, handleJumpEnd]);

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
  };
}
