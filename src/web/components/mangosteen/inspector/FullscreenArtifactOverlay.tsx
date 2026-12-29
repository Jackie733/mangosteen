import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Minimize2, X } from "lucide-react";
import { DISMISS_PRIORITY, useDismissibleLayer } from "../../../lib/dismissibleLayer.ts";
import { hasOpenFloatingPopup } from "../../../lib/focusTrap.ts";
import { cn } from "../../../lib/utils.ts";
import { Button } from "../../ui/button.tsx";
import {
  DesktopWindowControls,
  handleDesktopHeaderDoubleClick,
  useDesktopRuntimeInfo,
} from "../DesktopTitlebar.tsx";

export interface FullscreenArtifactOverlayProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  actions?: ReactNode;
  testId?: string;
  /** Subtle iOS-style top scroll-fade mask below the 48px floating header. */
  scrollFade?: boolean;
  children: ReactNode;
}

export function FullscreenArtifactOverlay({
  open,
  onClose,
  title,
  subtitle,
  icon,
  actions,
  testId = "fullscreen-artifact-overlay",
  scrollFade = true,
  children,
}: FullscreenArtifactOverlayProps) {
  const { isDesktop, isMac, showMacTrafficLightInset } = useDesktopRuntimeInfo();
  const showWindowControlsHere = isDesktop && !isMac;
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const node = overlayRef.current;
    if (node && !node.contains(document.activeElement)) {
      node.focus({ preventScroll: true });
    }
  }, [open]);

  useDismissibleLayer(
    open,
    DISMISS_PRIORITY.FULLSCREEN,
    () => {
      onCloseRef.current();
    },
    {
      canDismiss: (event) => {
        if (hasOpenFloatingPopup()) return false;
        // Do not close fullscreen if a nested alert/modal dialog is mounted above it.
        if (document.querySelector('[data-slot="alert-dialog-popup"], [data-slot="dialog-popup"]')) {
          return false;
        }
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return false;
        }
        if (target?.closest(".xterm") && !event.shiftKey) {
          return false;
        }
        return true;
      },
    },
  );

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      data-testid={testId}
      className="fixed inset-0 z-[var(--z-fullscreen)] flex flex-col bg-[var(--surface-paper)] text-foreground outline-none"
    >
      <header
        data-tauri-drag-region={isDesktop ? "" : undefined}
        onDoubleClick={handleDesktopHeaderDoubleClick}
        className={cn(
          "flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-[var(--surface-paper)]/95 backdrop-blur-sm",
          showMacTrafficLightInset ? "pl-[78px]" : "pl-3",
          showWindowControlsHere ? "pr-2" : "pr-3",
        )}
      >
        <div
          data-tauri-drag-region={isDesktop ? "" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-testid="fullscreen-overlay-close-btn"
            aria-label="退出全屏"
            title="退出全屏 (Esc)"
            onClick={onClose}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <Minimize2 aria-hidden="true" className="size-3.5" />
          </Button>
          {icon && <span className="inline-flex shrink-0 items-center text-muted-foreground">{icon}</span>}
          <span className="truncate text-sm font-semibold text-foreground">{title}</span>
          {subtitle && (
            <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground sm:inline" title={subtitle}>
              {subtitle}
            </span>
          )}
        </div>

        <div className="flex h-full shrink-0 items-center gap-1.5">
          {actions}
          <span
            aria-hidden="true"
            className="hidden items-center rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-flex"
          >
            Esc
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭全屏预览"
            title="关闭全屏预览 (Esc)"
            onClick={onClose}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <X aria-hidden="true" className="size-3.5" />
          </Button>
          {showWindowControlsHere && (
            <>
              <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/70" />
              <DesktopWindowControls />
            </>
          )}
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {scrollFade && <div aria-hidden="true" className="inspector-fullscreen-fade" />}
        {children}
      </div>
    </div>,
    document.body,
  );
}
