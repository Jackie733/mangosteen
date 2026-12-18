import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Paperclip } from "lucide-react";
import {
  clampPopoverTop,
  formatTurnTimestamp,
  MIN_TURN_RAIL_COUNT,
  resolveActiveTurnIndex,
  type TurnRailItem,
} from "../../lib/turnRail.ts";
import { cn } from "../../lib/utils.ts";

const JUMP_LOCK_MS = 1200;
const PINNED_SCROLL_DRIFT_PX = 4;
const DEFAULT_CARD_HEIGHT = 88;
const POPOVER_PADDING_PX = 12;

export function ConversationTurnRail({
  taskId,
  turns,
  shellRef,
  viewportRef,
  contentRef,
  turnElementsRef,
  scrollToBottomSignal = 0,
  onSelectTurn,
}: {
  taskId: string | null;
  turns: readonly TurnRailItem[];
  shellRef: React.RefObject<HTMLDivElement | null>;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  turnElementsRef: React.RefObject<Map<string, HTMLDivElement>>;
  scrollToBottomSignal?: number;
  onSelectTurn: (turnId: string) => boolean | void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const dotRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingJumpRef = useRef<{ turnId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const pinnedSelectionRef = useRef<{ turnId: string; settledScrollTop: number | null } | null>(null);
  const rafRef = useRef<number | null>(null);

  const [activeIndex, setActiveIndex] = useState<number>(() => Math.max(0, turns.length - 1));
  const activeIndexRef = useRef<number>(activeIndex);
  activeIndexRef.current = activeIndex;

  const [previewTurnId, setPreviewTurnId] = useState<string | null>(null);
  const [cardTop, setCardTop] = useState<number>(POPOVER_PADDING_PX);
  const [trackFade, setTrackFade] = useState<{ top: boolean; bottom: boolean }>({
    top: false,
    bottom: false,
  });

  const enabled = turns.length >= MIN_TURN_RAIL_COUNT;

  const clearPendingJump = useCallback(() => {
    if (pendingJumpRef.current) {
      clearTimeout(pendingJumpRef.current.timer);
      pendingJumpRef.current = null;
    }
  }, []);

  const settlePendingJump = useCallback(() => {
    if (!pendingJumpRef.current) return;
    clearPendingJump();
    const viewport = viewportRef.current;
    if (pinnedSelectionRef.current && viewport) {
      pinnedSelectionRef.current = {
        turnId: pinnedSelectionRef.current.turnId,
        settledScrollTop: viewport.scrollTop,
      };
    }
  }, [clearPendingJump, viewportRef]);

  const clearPinnedSelection = useCallback(() => {
    pinnedSelectionRef.current = null;
  }, []);

  const syncTrackFade = useCallback(() => {
    const track = trackRef.current;
    if (!track || track.clientHeight <= 0) return;
    const overflow = track.scrollHeight - track.clientHeight > 2;
    const top = overflow && track.scrollTop > 2;
    const bottom = overflow && track.scrollHeight - track.clientHeight - track.scrollTop > 2;
    setTrackFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  const ensureActiveDotVisible = useCallback(
    (opts?: { instant?: boolean }) => {
      if (!enabled) return;
      const track = trackRef.current;
      const activeTurn = turns[activeIndexRef.current];
      const dot = activeTurn ? dotRefs.current.get(activeTurn.id) : null;
      if (!track || !dot || track.clientHeight <= 0 || track.scrollHeight <= track.clientHeight + 2) {
        return;
      }

      const dotTop = dot.offsetTop;
      const dotBottom = dotTop + dot.offsetHeight;
      const viewTop = track.scrollTop;
      const viewBottom = viewTop + track.clientHeight;
      const margin = 24;

      if (dotTop < viewTop + margin || dotBottom > viewBottom - margin) {
        const targetTop = Math.max(
          0,
          Math.min(
            track.scrollHeight - track.clientHeight,
            dotTop - track.clientHeight / 2 + dot.offsetHeight / 2,
          ),
        );
        const prefersReducedMotion =
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        track.scrollTo({
          top: targetTop,
          behavior: opts?.instant || prefersReducedMotion ? "instant" : "smooth",
        });
        syncTrackFade();
      }
    },
    [enabled, turns, syncTrackFade],
  );

  const syncCardPosition = useCallback(
    (turnId: string | null) => {
      if (!turnId) return;
      const shell = shellRef.current;
      const dot = dotRefs.current.get(turnId);
      if (!shell || !dot) return;
      const shellRect = shell.getBoundingClientRect();
      const dotRect = dot.getBoundingClientRect();
      const dotCenterY = dotRect.top + dotRect.height / 2 - shellRect.top;
      const cardHeight = cardRef.current?.offsetHeight || DEFAULT_CARD_HEIGHT;
      const nextTop = clampPopoverTop(dotCenterY, cardHeight, shell.clientHeight, POPOVER_PADDING_PX);
      setCardTop((prev) => (Math.abs(prev - nextTop) < 0.5 ? prev : nextTop));
    },
    [shellRef],
  );

  const syncActiveTurn = useCallback(() => {
    if (!enabled) return;
    if (pendingJumpRef.current) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    let pinnedIndex: number | null = null;
    const pinned = pinnedSelectionRef.current;
    if (pinned) {
      const idx = turns.findIndex((t) => t.id === pinned.turnId);
      if (idx < 0) {
        pinnedSelectionRef.current = null;
      } else if (
        pinned.settledScrollTop !== null &&
        Math.abs(viewport.scrollTop - pinned.settledScrollTop) > PINNED_SCROLL_DRIFT_PX
      ) {
        // User scrolled away after the explicit jump settled; resume viewport scroll-spy.
        pinnedSelectionRef.current = null;
      } else {
        pinnedIndex = idx;
      }
    }

    const map = turnElementsRef.current;
    const itemTops: number[] = [];
    let fallbackTop = viewport.getBoundingClientRect().top;
    for (const turn of turns) {
      const el = map.get(turn.id);
      if (el) {
        const top = el.getBoundingClientRect().top;
        itemTops.push(top);
        fallbackTop = top;
      } else {
        itemTops.push(fallbackTop);
      }
    }
    const nextIdx = resolveActiveTurnIndex({
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
      clientHeight: viewport.clientHeight,
      viewportTop: viewport.getBoundingClientRect().top,
      itemTops,
      pinnedIndex,
    });
    if (nextIdx >= 0) {
      setActiveIndex((prev) => (prev === nextIdx ? prev : nextIdx));
    }
  }, [enabled, turns, turnElementsRef, viewportRef]);

  const scheduleSync = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      syncActiveTurn();
    });
  }, [syncActiveTurn]);

  // Reset transient hover/jump/pinned states on task switch.
  useEffect(() => {
    clearPendingJump();
    clearPinnedSelection();
    setPreviewTurnId(null);
    setActiveIndex(Math.max(0, turns.length - 1));
    scheduleSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  // Explicitly jumping back to bottom releases any pinned earlier turn selection.
  useEffect(() => {
    if (scrollToBottomSignal === 0) return;
    clearPendingJump();
    clearPinnedSelection();
    scheduleSync();
  }, [scrollToBottomSignal, clearPendingJump, clearPinnedSelection, scheduleSync]);

  // Keep activeIndex, pinnedSelection, and previewTurnId valid when turns change (e.g. new message or rewind).
  useEffect(() => {
    if (previewTurnId && !turns.some((t) => t.id === previewTurnId)) {
      setPreviewTurnId(null);
    }
    if (pinnedSelectionRef.current && !turns.some((t) => t.id === pinnedSelectionRef.current?.turnId)) {
      pinnedSelectionRef.current = null;
    }
    setActiveIndex((prev) => (turns.length === 0 ? 0 : Math.min(prev, turns.length - 1)));
    scheduleSync();
    syncTrackFade();
  }, [turns, previewTurnId, scheduleSync, syncTrackFade]);

  // Subscribe to viewport scrolling and layout changes (including track reveal/resize).
  useEffect(() => {
    if (!enabled) return;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    const track = trackRef.current;
    if (!viewport) return;

    const handleManualInterrupt = () => {
      if (pendingJumpRef.current || pinnedSelectionRef.current) {
        clearPendingJump();
        clearPinnedSelection();
        scheduleSync();
      }
    };

    const handleScrollEnd = () => {
      if (pendingJumpRef.current) {
        settlePendingJump();
      }
      scheduleSync();
    };

    viewport.addEventListener("scroll", scheduleSync, { passive: true });
    viewport.addEventListener("scrollend", handleScrollEnd);
    viewport.addEventListener("wheel", handleManualInterrupt, { passive: true });
    viewport.addEventListener("touchstart", handleManualInterrupt, { passive: true });

    const viewportObserver = new ResizeObserver(() => {
      scheduleSync();
      syncTrackFade();
    });
    viewportObserver.observe(viewport);
    if (content) viewportObserver.observe(content);

    const trackObserver = track
      ? new ResizeObserver(() => {
          syncTrackFade();
          ensureActiveDotVisible({ instant: true });
        })
      : null;
    if (track && trackObserver) {
      trackObserver.observe(track);
    }

    scheduleSync();
    syncTrackFade();
    ensureActiveDotVisible({ instant: true });

    return () => {
      viewport.removeEventListener("scroll", scheduleSync);
      viewport.removeEventListener("scrollend", handleScrollEnd);
      viewport.removeEventListener("wheel", handleManualInterrupt);
      viewport.removeEventListener("touchstart", handleManualInterrupt);
      viewportObserver.disconnect();
      trackObserver?.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    enabled,
    viewportRef,
    contentRef,
    scheduleSync,
    clearPendingJump,
    clearPinnedSelection,
    settlePendingJump,
    syncTrackFade,
    ensureActiveDotVisible,
  ]);

  useEffect(() => {
    return () => {
      clearPendingJump();
    };
  }, [clearPendingJump]);

  // Keep active dot visible inside the rail track when the conversation is very long.
  useEffect(() => {
    ensureActiveDotVisible();
  }, [enabled, activeIndex, turns, ensureActiveDotVisible]);

  // Keep preview card aligned to the hovered/focused dot (including after card renders its real height).
  useLayoutEffect(() => {
    if (!previewTurnId) return;
    syncCardPosition(previewTurnId);
  }, [previewTurnId, syncCardPosition, turns.length]);

  const handleSelect = useCallback(
    (turn: TurnRailItem) => {
      clearPendingJump();
      setActiveIndex(turn.index);
      pinnedSelectionRef.current = { turnId: turn.id, settledScrollTop: null };
      const moved = onSelectTurn(turn.id);
      if (moved === false) {
        const viewport = viewportRef.current;
        pinnedSelectionRef.current = {
          turnId: turn.id,
          settledScrollTop: viewport ? viewport.scrollTop : 0,
        };
        return;
      }
      const timer = setTimeout(() => {
        settlePendingJump();
        scheduleSync();
      }, JUMP_LOCK_MS);
      pendingJumpRef.current = { turnId: turn.id, timer };
    },
    [clearPendingJump, onSelectTurn, viewportRef, settlePendingJump, scheduleSync],
  );

  const handleDotKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPreviewTurnId(null);
        e.currentTarget.blur();
        return;
      }

      let nextIndex: number | null = null;
      if (e.key === "ArrowDown") nextIndex = Math.min(turns.length - 1, index + 1);
      else if (e.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
      else if (e.key === "Home") nextIndex = 0;
      else if (e.key === "End") nextIndex = turns.length - 1;

      if (nextIndex !== null) {
        e.preventDefault();
        const nextTurn = turns[nextIndex];
        if (nextTurn) {
          dotRefs.current.get(nextTurn.id)?.focus();
          setPreviewTurnId(nextTurn.id);
          syncCardPosition(nextTurn.id);
        }
      }
    },
    [turns, syncCardPosition],
  );

  if (!enabled) return null;

  const previewTurn = previewTurnId ? (turns.find((t) => t.id === previewTurnId) ?? null) : null;
  const previewTimestamp = previewTurn ? formatTurnTimestamp(previewTurn.at) : "";
  const statusMeta =
    previewTurn?.status === "running"
      ? { label: "运行中", className: "text-brand" }
      : previewTurn?.status === "failed"
        ? { label: "运行失败", className: "text-destructive" }
        : previewTurn?.status === "cancelled"
          ? { label: "已停止", className: "text-muted-foreground" }
          : null;
  const showAttachmentHint = Boolean(
    previewTurn &&
      previewTurn.attachmentCount > 0 &&
      !previewTurn.previewText.startsWith("[图片]") &&
      !previewTurn.previewText.startsWith("[附件]"),
  );
  const showTopMeta = Boolean(previewTurn && (previewTurn.badge || statusMeta || showAttachmentHint));

  return (
    <>
      <nav
        aria-label="会话轮次导航"
        data-testid="turn-rail"
        className="turn-rail absolute top-1/2 z-20 -translate-y-1/2 select-none"
        onMouseLeave={() => setPreviewTurnId(null)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setPreviewTurnId(null);
          }
        }}
      >
        <div
          ref={trackRef}
          data-fade-top={trackFade.top ? "true" : undefined}
          data-fade-bottom={trackFade.bottom ? "true" : undefined}
          onScroll={() => {
            syncTrackFade();
            if (previewTurnId) syncCardPosition(previewTurnId);
          }}
          className="turn-rail-track flex flex-col items-center py-1"
        >
          {turns.map((turn) => {
            const isActive = turn.index === activeIndex;
            const isPreviewed = turn.id === previewTurnId;
            const isRunning = turn.status === "running";
            return (
              <button
                key={turn.id}
                ref={(node) => {
                  if (node) dotRefs.current.set(turn.id, node);
                  else dotRefs.current.delete(turn.id);
                }}
                type="button"
                tabIndex={isActive ? 0 : -1}
                aria-label={`第 ${turn.turnNumber} / ${turns.length} 轮：${turn.previewText}`}
                aria-current={isActive ? "location" : undefined}
                data-testid={`turn-rail-dot-${turn.id}`}
                data-active={isActive ? "true" : "false"}
                data-turn-index={turn.turnNumber}
                onMouseEnter={() => {
                  setPreviewTurnId(turn.id);
                  syncCardPosition(turn.id);
                }}
                onFocus={() => {
                  setPreviewTurnId(turn.id);
                  syncCardPosition(turn.id);
                }}
                onClick={() => handleSelect(turn)}
                onKeyDown={(e) => handleDotKeyDown(e, turn.index)}
                className="group/dot flex h-3.5 w-5 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block rounded-full transition-[width,height,background-color,box-shadow] duration-150",
                    "group-focus-visible/dot:ring-2 group-focus-visible/dot:ring-ring group-focus-visible/dot:ring-offset-1 group-focus-visible/dot:ring-offset-background",
                    isActive
                      ? isPreviewed
                        ? "size-[7.5px] bg-foreground"
                        : "size-[6.5px] bg-foreground"
                      : isPreviewed
                        ? "size-[7px] bg-foreground/70"
                        : "size-[5px] bg-foreground/22 group-hover/dot:size-[7px] group-hover/dot:bg-foreground/65",
                    isRunning && "ring-2 ring-brand/35",
                  )}
                />
              </button>
            );
          })}
        </div>
      </nav>

      {previewTurn && (
        <div
          ref={cardRef}
          role="tooltip"
          data-testid="turn-rail-preview"
          data-turn-id={previewTurn.id}
          style={{ top: `${cardTop}px` }}
          className="turn-rail-preview pointer-events-none absolute z-30 w-72 max-w-[calc(100%-56px)] rounded-xl border border-border bg-popover px-3.5 py-2.5 text-popover-foreground shadow-[0_8px_28px_-6px_rgba(0,0,0,0.12),0_2px_6px_-2px_rgba(0,0,0,0.06)] dark:shadow-[0_12px_32px_-6px_rgba(0,0,0,0.5)]"
        >
          {showTopMeta && (
            <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
              {previewTurn.badge && (
                <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground">
                  {previewTurn.badge}
                </span>
              )}
              {showAttachmentHint && (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Paperclip aria-hidden="true" className="size-3" />
                  <span>{previewTurn.attachmentCount}</span>
                </span>
              )}
              {statusMeta && (
                <span className={cn("font-medium", statusMeta.className)}>{statusMeta.label}</span>
              )}
            </div>
          )}
          <p className="line-clamp-3 break-words text-sm leading-5 text-foreground">
            {previewTurn.previewText}
          </p>
          <div className="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground tabular-nums">
            <span>
              {previewTurn.turnNumber} / {turns.length}
            </span>
            {previewTimestamp && <span>{previewTimestamp}</span>}
          </div>
        </div>
      )}
    </>
  );
}
