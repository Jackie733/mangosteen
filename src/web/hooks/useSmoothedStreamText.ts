import { useEffect, useRef, useState } from "react";

const SMALL_DELTA_PASSTHROUGH_CHARS = 6;
const CATCHUP_RATIO = 0.22;
const MIN_BURST_STEP_CHARS = 3;
const MAX_BURST_STEP_CHARS = 48;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Pure cursor advancement step for adaptive burst stream smoothing.
 * - Small increments (<= 6 chars) or non-prefix jumps pass through immediately with 0 delay.
 * - Large bursts (e.g. 35-60 char ACP chunks) catch up exponentially within ~120-200ms
 *   while preserving UTF-16 surrogate pairs (emoji) and contiguous markdown backtick runs.
 */
export function advanceSmoothCursor(displayed: string, target: string): string {
  if (!target || target === displayed) return target;
  if (target.length < displayed.length || !target.startsWith(displayed)) {
    return target;
  }
  const backlog = target.length - displayed.length;
  if (backlog <= SMALL_DELTA_PASSTHROUGH_CHARS) {
    return target;
  }

  const step = Math.min(
    MAX_BURST_STEP_CHARS,
    Math.max(MIN_BURST_STEP_CHARS, Math.ceil(backlog * CATCHUP_RATIO)),
  );
  let nextEnd = Math.min(target.length, displayed.length + step);

  // Never split a UTF-16 surrogate pair (e.g. emoji or CJK Extension B).
  if (nextEnd < target.length && isHighSurrogate(target.charCodeAt(nextEnd - 1))) {
    nextEnd += 1;
  }

  // Keep markdown code fences (```) together when landing inside a backtick run.
  if (nextEnd < target.length && target.charCodeAt(nextEnd - 1) === 96 /* ` */) {
    let extra = 0;
    while (nextEnd < target.length && target.charCodeAt(nextEnd) === 96 && extra < 3) {
      nextEnd += 1;
      extra += 1;
    }
  }

  return target.slice(0, nextEnd);
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * View-layer adaptive stream smoothing hook:
 * - Does not mutate or delay underlying streamStore data.
 * - Passes through immediately when `!streaming`, `prefers-reduced-motion: reduce`, or small deltas.
 * - Smoothly drains burst chunks over requestAnimationFrame and flushes immediately on turn end.
 */
export function useSmoothedStreamText(target: string, streaming: boolean): string {
  const reducedMotion = prefersReducedMotion();
  const [displayed, setDisplayed] = useState<string>(() => target);
  const targetRef = useRef<string>(target);
  targetRef.current = target;

  // Immediate flush/reset when streaming ends, reduced motion is active, or target shrinks/diverges.
  const immediateTarget =
    !streaming ||
    reducedMotion ||
    target.length < displayed.length ||
    !target.startsWith(displayed) ||
    target.length - displayed.length <= SMALL_DELTA_PASSTHROUGH_CHARS;

  useEffect(() => {
    if (immediateTarget) {
      if (displayed !== target) {
        setDisplayed(target);
      }
      return;
    }

    let rafId: number | null = null;
    const tick = () => {
      rafId = null;
      const latestTarget = targetRef.current;
      let shouldContinue = false;
      setDisplayed((prev) => {
        const next = advanceSmoothCursor(prev, latestTarget);
        shouldContinue = next.length < latestTarget.length;
        return next;
      });
      if (shouldContinue && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(tick);
    } else {
      setDisplayed(target);
    }

    return () => {
      if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [immediateTarget, target, displayed]);

  return immediateTarget ? target : displayed;
}
