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
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const pinToBottom = useCallback((el: HTMLElement, bottom: number) => {
    const wasJumping = jumpTargetRef.current !== null;
    jumpTargetRef.current = null;
    if (wasJumping || el.scrollTop !== bottom) {
      el.scrollTo({ top: bottom, behavior: "instant" });
    }
    // A queued scroll event might include both this jump and a subsequent manual scroll.
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
    setShowScrollToBottom(false);
  }, []);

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
  }, []);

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
    const target = jumpTargetRef.current;
    if (!el || target === null) return;
    const bottom = getViewportBottom(el);
    if (el.scrollTop >= Math.min(target, bottom) - BOTTOM_TOLERANCE) {
      pinToBottom(el, bottom);
    } else {
      // Native input can interrupt the smooth jump without moving upward.
      jumpTargetRef.current = null;
      followBottomRef.current = false;
      setShowScrollToBottom(bottom - el.scrollTop > SHOW_JUMP_DISTANCE);
    }
  }, [pinToBottom]);

  const scrollToBottom = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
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
  }, [pinToBottom]);

  // Jump to the newest content when the task changes: cached conversations reuse the same
  // viewport node, so scrollTop would otherwise carry over to the incoming task.
  useLayoutEffect(() => {
    followBottomRef.current = true;
    const el = viewportRef.current;
    if (el) pinToBottom(el, getViewportBottom(el));
  }, [resetKey, active, pinToBottom]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(handleViewportResize);
    observer.observe(content);
    observer.observe(el);
    el.addEventListener("scrollend", handleJumpEnd);
    return () => {
      observer.disconnect();
      el.removeEventListener("scrollend", handleJumpEnd);
    };
  }, [active, handleViewportResize, handleJumpEnd]);

  return {
    viewportRef,
    contentRef,
    showScrollToBottom,
    onScroll,
    scrollToBottom,
  };
}
