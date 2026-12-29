import { cn } from "../../../lib/utils.ts";

export const COMPOSER_LAYOUT_SYNC_EVENT = "mgs:composer-layout-sync";

export interface ComposerLayoutSyncDetail {
  height: number;
  delta: number;
  morphed: boolean;
}

export function dispatchComposerLayoutSync(detail: ComposerLayoutSyncDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ComposerLayoutSyncDetail>(COMPOSER_LAYOUT_SYNC_EVENT, { detail }),
  );
}

function HintKey({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-4 items-center rounded bg-[var(--surface-sunken)] px-1 font-mono text-xs font-medium text-muted-foreground ring-1 ring-border/70">
      {children}
    </kbd>
  );
}

/**
 * Contextual hint strip beneath the Composer.
 * Stays completely absent during idle typing (shortcuts live in `?` / `⌘⇧/` cheat sheet)
 * and appears ONLY when dynamic mode semantics matter: morphed approval or busy queue/steer.
 */
export function ComposerHintLine({
  focused,
  isMorphed = false,
  isBusy = false,
  canSteer = false,
  className,
}: {
  focused: boolean;
  isMorphed?: boolean;
  isBusy?: boolean;
  canSteer?: boolean;
  className?: string;
}) {
  const showContextualHints = isMorphed || (focused && isBusy);
  if (!showContextualHints) return null;

  return (
    <div
      data-testid="composer-hint-line"
      data-focused={focused ? "true" : "false"}
      className={cn(
        "flex h-5 items-center justify-between gap-2 overflow-hidden px-1.5 text-xs whitespace-nowrap text-[var(--text-tertiary)] select-none",
        className,
      )}
    >
      {isMorphed ? (
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex shrink-0 items-center gap-1">
            <HintKey>1-9</HintKey>
            <span>选择</span>
          </span>
          <span aria-hidden="true" className="opacity-45">
            ·
          </span>
          <span className="inline-flex shrink-0 items-center gap-1">
            <HintKey>⌘Enter</HintKey>
            <span>确认</span>
          </span>
          <span aria-hidden="true" className="hidden opacity-45 @[32rem]/composer:inline">
            ·
          </span>
          <span className="hidden shrink-0 items-center gap-1 @[32rem]/composer:inline-flex">
            <HintKey>Esc</HintKey>
            <span>折叠</span>
          </span>
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1">
            <HintKey>Enter</HintKey>
            <span>排队</span>
          </span>
          {canSteer && (
            <>
              <span aria-hidden="true" className="opacity-45">
                ·
              </span>
              <span className="inline-flex shrink-0 items-center gap-1">
                <HintKey>⌘Enter</HintKey>
                <span>介入</span>
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
