import { useCallback, useLayoutEffect, useRef, useState } from "react";

export const SHOW_JUMP_DISTANCE = 80;
export const BOTTOM_TOLERANCE = 1; // scrollTop can be fractional, unlike dimensions.

export function getViewportBottom(el: Pick<HTMLElement, "scrollHeight" | "clientHeight">): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

export interface ChatScrollController {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  showScrollToBottom: boolean;
  onScroll: () => void;
  scrollToBottom: () => void;
  scrollToElement: (
    targetEl: HTMLElement,
    options?: { offset?: number; behavior?: ScrollBehavior },
  ) => boolean;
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
  const followBottomRef = useRef(true);
  const jumpTargetRef = useRef<number | null>(null);
  const elementJumpRef = useRef<{
    targetTop: number;
    instant: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const clearElementJump = useCallback(() => {
    if (elementJumpRef.current?.timer) {
      clearTimeout(elementJumpRef.current.timer);
    }
    elementJumpRef.current = null;
  }, []);

  const pinToBottom = useCallback((el: HTMLElement, bottom: number) => {
    clearElementJump();
    const wasJumping = jumpTargetRef.current !== null;
    jumpTargetRef.current = null;
    if (wasJumping || el.scrollTop !== bottom) {
      el.scrollTo({ top: bottom, behavior: "instant" });
    }
    // A queued scroll event might include both this jump and a subsequent manual scroll.
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
    setShowScrollToBottom(false);
  }, [clearElementJump]);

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
      setShowScrollToBottom(distance > SHOW_JUMP_DISTANCE);
      return;
    }

    if (distance <= BOTTOM_TOLERANCE) {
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
    setShowScrollToBottom(distance > SHOW_JUMP_DISTANCE);
  }, [clearElementJump]);

  const handleViewportResize = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    // Keep the high-water mark so a subsequent scroll event caused by height shrink still detects `shrank`.
    if (el.scrollHeight > lastScrollHeightRef.current) {
      lastScrollHeightRef.current = el.scrollHeight;
    }
    const bottom = getViewportBottom(el);
    if (followBottomRef.current) {
      // Let an explicit jump finish unless layout invalidated its destination.
      if (jumpTargetRef.current !== bottom) pinToBottom(el, bottom);
    } else {
      setShowScrollToBottom(bottom - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [pinToBottom]);

  const handleJumpEnd = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (elementJumpRef.current !== null) {
      clearElementJump();
      followBottomRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(getViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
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
      setShowScrollToBottom(bottom - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [clearElementJump, pinToBottom]);

  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    clearElementJump();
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
  }, [clearElementJump, pinToBottom]);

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
      const bottom = getViewportBottom(el);
      const targetRect = targetEl.getBoundingClientRect();
      const viewportRect = el.getBoundingClientRect();
      const rawTargetTop = el.scrollTop + (targetRect.top - viewportRect.top) - offset;
      const targetTop = Math.max(0, Math.min(bottom, rawTargetTop));
      followBottomRef.current = false;
      jumpTargetRef.current = null;
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      setShowScrollToBottom(bottom - targetTop > SHOW_JUMP_DISTANCE);

      const willMove = Math.abs(targetTop - el.scrollTop) > BOTTOM_TOLERANCE;
      if (willMove) {
        const instant = behavior === "instant";
        const timer = setTimeout(() => {
          elementJumpRef.current = null;
        }, instant ? 120 : 1200);
        elementJumpRef.current = { targetTop, instant, timer };
        el.scrollTo({ top: targetTop, behavior });
        if (instant) {
          lastScrollTopRef.current = el.scrollTop;
          lastScrollHeightRef.current = el.scrollHeight;
          setShowScrollToBottom(getViewportBottom(el) - el.scrollTop > SHOW_JUMP_DISTANCE);
        }
      }
      return willMove;
    },
    [clearElementJump],
  );

  // Jump to the newest content when the task changes: cached conversations reuse the same
  // viewport node, so scrollTop would otherwise carry over to the incoming task.
  useLayoutEffect(() => {
    clearElementJump();
    followBottomRef.current = true;
    const el = viewportRef.current;
    if (el) pinToBottom(el, getViewportBottom(el));
  }, [resetKey, active, clearElementJump, pinToBottom]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const handleManualInterrupt = () => {
      if (elementJumpRef.current !== null) {
        clearElementJump();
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
    showScrollToBottom,
    onScroll,
    scrollToBottom,
    scrollToElement,
  };
}
