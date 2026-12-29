import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, XIcon, type LucideIcon } from "lucide-react";
import { DISMISS_PRIORITY, useDismissibleLayer } from "../../lib/dismissibleLayer.ts";
import {
  hasOpenFloatingPopup,
  hasOpenModalDialog,
  resolveSafeDialogFinalFocus,
} from "../../lib/focusTrap.ts";
import { cn } from "../../lib/utils.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Button, type ButtonProps } from "../ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

export const WORKSPACE_CANVAS_HOST_ID = "mgs-workspace-canvas-host";
export const REQUEST_CLOSE_SETTINGS_EVENT = "mgs:request-close-settings";

export interface RequestCloseSettingsDetail {
  exceptTestId?: string;
  restoreFocus?: boolean;
  onConfirmed?: () => void;
  handled?: boolean;
}

export function dispatchRequestCloseSettings(detail?: RequestCloseSettingsDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<RequestCloseSettingsDetail>(REQUEST_CLOSE_SETTINGS_EVENT, { detail }),
  );
}

/**
 * Closes any open Settings canvas/dialog (prompting its dirty leave confirmation if unsaved edits exist)
 * before running `onConfirmed`. If no Settings surface is mounted, runs `onConfirmed` immediately.
 */
export function requestCloseSettingsBeforeAction(onConfirmed: () => void): void {
  if (typeof window === "undefined") {
    onConfirmed();
    return;
  }
  const detail: RequestCloseSettingsDetail = {
    restoreFocus: false,
    onConfirmed,
    handled: false,
  };
  dispatchRequestCloseSettings(detail);
  if (!detail.handled) {
    onConfirmed();
  }
}

const SettingsCloseContext = createContext<(() => void) | null>(null);

export function SettingsCloseButton({
  children,
  variant = "ghost",
  onClick,
  ...props
}: ButtonProps) {
  const requestClose = useContext(SettingsCloseContext);
  return (
    <Button
      type="button"
      variant={variant}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          requestClose?.();
        }
      }}
      {...props}
    >
      {children}
    </Button>
  );
}

const DESKTOP_OR_TABLET_MEDIA_QUERY = "(min-width: 768px)";

function useIsDesktopOrTabletViewport(): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(DESKTOP_OR_TABLET_MEDIA_QUERY).matches : true,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia(DESKTOP_OR_TABLET_MEDIA_QUERY);
    const sync = () => setMatches(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return matches;
}

export interface SettingsNavItem<T extends string = string> {
  id: T;
  label: string;
  icon: LucideIcon;
  dirty?: boolean;
}

export interface SettingsNavGroup<T extends string = string> {
  title?: string;
  items: SettingsNavItem<T>[];
}

export function SettingsDialogLayout<T extends string>({
  open,
  onOpenChange,
  testId,
  title,
  icon: HeaderIcon,
  headerBadge,
  groups,
  activeSection,
  onSelectSection,
  dialogClassName,
  dirty = false,
  dirtyMessage = "有未保存更改",
  onDiscard,
  bodyOverride,
  children,
  footer,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
  title: string;
  icon: LucideIcon;
  headerBadge?: ReactNode;
  groups: SettingsNavGroup<T>[];
  activeSection: T;
  onSelectSection: (section: T) => void;
  dialogClassName?: string;
  dirty?: boolean;
  dirtyMessage?: string;
  onDiscard?: () => void;
  /** Optional full-body replacement (e.g. loading or uninitialized project state). */
  bodyOverride?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const allItems = groups.flatMap((group) => group.items);
  const currentMeta = allItems.find((item) => item.id === activeSection) ?? allItems[0];
  const isDesktopOrTablet = useIsDesktopOrTabletViewport();
  const [deferredCanvasHost, setDeferredCanvasHost] = useState<HTMLElement | null>(null);
  const liveCanvasHost =
    isDesktopOrTablet && typeof document !== "undefined"
      ? document.getElementById(WORKSPACE_CANVAS_HOST_ID)
      : null;
  const canvasHost = liveCanvasHost ?? (isDesktopOrTablet ? deferredCanvasHost : null);
  const isInCanvas = isDesktopOrTablet && Boolean(canvasHost);

  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closingFromDiscardRef = useRef(false);
  const handledByAlertDialogRef = useRef(false);
  const pendingConfirmActionRef = useRef<(() => void) | null>(null);
  const shouldRestoreFocusRef = useRef(true);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  const wasInCanvasOpenRef = useRef(false);

  if (open && !prevOpenRef.current) {
    previousFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    shouldRestoreFocusRef.current = true;
    handledByAlertDialogRef.current = false;
  }
  prevOpenRef.current = open;

  useEffect(() => {
    if (!isDesktopOrTablet || !open || typeof document === "undefined") {
      setDeferredCanvasHost(null);
      return;
    }
    const host = document.getElementById(WORKSPACE_CANVAS_HOST_ID);
    if (host) {
      setDeferredCanvasHost(host);
    }
  }, [isDesktopOrTablet, open]);

  useEffect(() => {
    if (!open) {
      pendingConfirmActionRef.current = null;
      if (confirmLeaveOpen) {
        setConfirmLeaveOpen(false);
      }
    }
  }, [open, confirmLeaveOpen]);

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean, options?: { restoreFocus?: boolean }) => {
      if (!nextOpen) {
        if (options?.restoreFocus === false) {
          shouldRestoreFocusRef.current = false;
        }
        if (dirty) {
          setConfirmLeaveOpen(true);
          return;
        }
      }
      onOpenChange(nextOpen);
    },
    [dirty, onOpenChange],
  );

  const handleConfirmDiscardAndClose = useCallback(() => {
    closingFromDiscardRef.current = true;
    handledByAlertDialogRef.current = true;
    const nextAction = pendingConfirmActionRef.current;
    pendingConfirmActionRef.current = null;
    setConfirmLeaveOpen(false);
    onDiscard?.();
    onOpenChange(false);
    nextAction?.();
  }, [onDiscard, onOpenChange]);

  // Dismiss in-canvas Settings on Escape unless a nested dialog/alert/popover/select is open.
  useDismissibleLayer(
    isInCanvas && open && !confirmLeaveOpen,
    DISMISS_PRIORITY.DIALOG,
    () => {
      handleDialogOpenChange(false);
    },
    {
      canDismiss: () => !hasOpenModalDialog() && !hasOpenFloatingPopup(),
    },
  );

  // Close (or prompt dirty AlertDialog) when user clicks a task/Inbox in Left Navigator or opens another Settings canvas.
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onRequestClose = (event: Event) => {
      const detail = (event as CustomEvent<RequestCloseSettingsDetail | undefined>).detail;
      if (detail?.exceptTestId && detail.exceptTestId === testId) return;
      if (detail) detail.handled = true;
      if (dirty) {
        pendingConfirmActionRef.current = detail?.onConfirmed ?? null;
        handleDialogOpenChange(false, { restoreFocus: detail?.restoreFocus ?? false });
        return;
      }
      pendingConfirmActionRef.current = null;
      handleDialogOpenChange(false, { restoreFocus: detail?.restoreFocus ?? false });
      detail?.onConfirmed?.();
    };
    window.addEventListener(REQUEST_CLOSE_SETTINGS_EVENT, onRequestClose);
    return () => window.removeEventListener(REQUEST_CLOSE_SETTINGS_EVENT, onRequestClose);
  }, [open, testId, dirty, handleDialogOpenChange]);

  // Manage focus entry and restoration for In-Canvas mode (Mobile Dialog handles focus natively via Base UI).
  useEffect(() => {
    if (isInCanvas && open) {
      if (!wasInCanvasOpenRef.current) {
        wasInCanvasOpenRef.current = true;
        dispatchRequestCloseSettings({ exceptTestId: testId, restoreFocus: false });
        const panel = panelRef.current;
        if (panel && !panel.contains(document.activeElement)) {
          panel.focus({ preventScroll: true });
        }
      }
      return;
    }

    if (wasInCanvasOpenRef.current && !open) {
      wasInCanvasOpenRef.current = false;
      if (handledByAlertDialogRef.current) {
        handledByAlertDialogRef.current = false;
        return;
      }
      if (!shouldRestoreFocusRef.current) {
        return;
      }
      const triggerEl = previousFocusRef.current;
      const frame = window.requestAnimationFrame(() => {
        if (hasOpenModalDialog()) return;
        const host = document.getElementById(WORKSPACE_CANVAS_HOST_ID);
        if (host?.querySelector('[data-layout="in-canvas"]')) return;
        const target = resolveSafeDialogFinalFocus(triggerEl);
        if (target instanceof HTMLElement) {
          target.focus({ preventScroll: true });
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }

    if (!isInCanvas) {
      wasInCanvasOpenRef.current = false;
    }
  }, [isInCanvas, open, testId]);

  const requestClose = useCallback(() => {
    handleDialogOpenChange(false);
  }, [handleDialogOpenChange]);

  const hasFooter = footer !== null && footer !== undefined && footer !== false;

  const renderDirtyIndicator = () =>
    dirty ? (
      <span
        data-testid="settings-dirty-indicator"
        className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-muted-foreground"
      >
        <span aria-hidden="true" className="size-2 rounded-full bg-brand" />
        <span>{dirtyMessage}</span>
      </span>
    ) : null;

  const renderInCanvasFooterContent = () => (
    <div className="mx-auto flex w-full max-w-3xl flex-row items-center justify-start gap-3">
      <div className="flex items-center gap-2">{footer}</div>
      {renderDirtyIndicator()}
    </div>
  );

  const renderDirtyFooterContent = () => (
    <>
      {renderDirtyIndicator()}
      <div className="flex items-center justify-end gap-2">{footer}</div>
    </>
  );

  const inCanvasView =
    isInCanvas && open && canvasHost
      ? createPortal(
          <div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            data-testid={testId}
            data-layout="in-canvas"
            className={cn(
              "pointer-events-auto relative flex h-full w-full flex-col overflow-hidden bg-[var(--surface-paper)] text-foreground outline-none",
              dialogClassName,
            )}
          >
            <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-[var(--surface-paper)] px-4 pe-12">
              <div className="flex min-w-0 items-center gap-2.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="settings-back-btn"
                  onClick={() => handleDialogOpenChange(false)}
                  className="-ms-1 gap-1.5 text-muted-foreground hover:text-foreground"
                >
                  <ArrowLeft aria-hidden="true" className="size-3.5" />
                  <span>返回工作区</span>
                </Button>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
                <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
                  <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{title}</span>
                </h2>
                {headerBadge}
              </div>
              {!hasFooter && renderDirtyIndicator()}
            </header>

            {bodyOverride ? (
              <div className="flex min-h-0 flex-1 flex-col bg-[var(--surface-paper)]">
                <ScrollArea className="min-h-0 flex-1">
                  <div className="mx-auto w-full max-w-3xl px-6 py-6 lg:px-8">{bodyOverride}</div>
                </ScrollArea>
                {hasFooter && (
                  <footer
                    data-testid="settings-footer"
                    className="shrink-0 border-t border-border bg-[var(--surface-paper)] px-6 py-3 lg:px-8"
                  >
                    {renderInCanvasFooterContent()}
                  </footer>
                )}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-row overflow-hidden">
                <nav
                  aria-label={`${title}导航`}
                  data-testid="settings-sidebar-nav"
                  className="w-[200px] shrink-0 overflow-y-auto border-e border-border bg-[var(--surface-sunken)]/60 px-2.5 py-4 lg:w-[220px]"
                >
                  <div className="flex flex-col items-stretch gap-4">
                    {groups.map((group, groupIndex) => (
                      <div
                        key={group.title ?? groupIndex}
                        className="flex flex-col items-stretch gap-0.5"
                      >
                        {group.title && (
                          <span className="px-2.5 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
                            {group.title}
                          </span>
                        )}
                        {group.items.map((item) => {
                          const active = item.id === activeSection;
                          const ItemIcon = item.icon;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              data-testid={`settings-nav-${item.id}`}
                              aria-current={active ? "page" : undefined}
                              onClick={() => onSelectSection(item.id)}
                              className={cn(
                                "relative flex w-full shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                                active
                                  ? "bg-brand-soft font-semibold text-brand before:absolute before:inset-y-1.5 before:start-0 before:w-[2.5px] before:rounded-full before:bg-brand"
                                  : "font-medium text-muted-foreground hover:bg-accent hover:text-foreground",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2.5">
                                <ItemIcon
                                  aria-hidden="true"
                                  className={cn("size-4 shrink-0", active && "text-brand")}
                                />
                                <span className="truncate">{item.label}</span>
                              </span>
                              {item.dirty && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-brand"
                                  aria-label="有未保存更改"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </nav>

                <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-paper)]">
                  <ScrollArea className="min-h-0 flex-1">
                    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-6 py-6 lg:px-8">
                      {currentMeta && (
                        <div className="flex items-center justify-between border-b border-border/70 pb-3">
                          <h3 className="text-base font-semibold tracking-tight text-foreground">
                            {currentMeta.label}
                          </h3>
                        </div>
                      )}
                      {children}
                    </div>
                  </ScrollArea>

                  {hasFooter && (
                    <footer
                      data-testid="settings-footer"
                      className="shrink-0 border-t border-border bg-[var(--surface-paper)] px-6 py-3 lg:px-8"
                    >
                      {renderInCanvasFooterContent()}
                    </footer>
                  )}
                </div>
              </div>
            )}

            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="关闭"
              title="关闭 (Esc)"
              data-testid="settings-close-btn"
              onClick={() => handleDialogOpenChange(false)}
              className="absolute end-3 top-2.5 text-muted-foreground hover:text-foreground"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </Button>
          </div>,
          canvasHost,
        )
      : null;

  return (
    <SettingsCloseContext.Provider value={requestClose}>
      {isInCanvas ? (
        inCanvasView
      ) : (
        <Dialog open={open} onOpenChange={(next) => handleDialogOpenChange(next)}>
          <DialogPopup
            data-testid={testId}
            data-layout="mobile-sheet"
            finalFocus={() => resolveSafeDialogFinalFocus(previousFocusRef.current)}
            className={cn("min-h-[360px] max-w-2xl", dialogClassName)}
          >
            <DialogHeader className="shrink-0 border-b border-border bg-[var(--surface-paper)] px-5 py-3.5">
              <div className="flex min-w-0 items-center justify-between gap-2 pe-8">
                <div className="flex min-w-0 items-center gap-2">
                  <DialogTitle className="flex min-w-0 items-center gap-2 text-lg">
                    <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{title}</span>
                  </DialogTitle>
                  {headerBadge}
                </div>
                {!hasFooter && renderDirtyIndicator()}
              </div>
              <DialogDescription className="sr-only">
                {currentMeta?.label || title}
              </DialogDescription>
            </DialogHeader>

            {bodyOverride ? (
              <ScrollArea className="min-h-0 flex-1 bg-[var(--surface-paper)]">
                <div className="mx-auto w-full max-w-3xl p-4">{bodyOverride}</div>
              </ScrollArea>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <nav
                  aria-label={`${title}导航`}
                  data-testid="settings-sidebar-nav"
                  className="shrink-0 overflow-x-auto border-b border-border bg-[var(--surface-navigator)] px-3 py-2"
                >
                  <div className="flex items-center gap-1">
                    {groups.map((group, groupIndex) => (
                      <div
                        key={group.title ?? groupIndex}
                        className="flex items-center gap-1"
                      >
                        {group.items.map((item) => {
                          const active = item.id === activeSection;
                          const ItemIcon = item.icon;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              data-testid={`settings-nav-${item.id}`}
                              aria-current={active ? "page" : undefined}
                              onClick={() => onSelectSection(item.id)}
                              className={cn(
                                "flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                                active
                                  ? "border-brand/20 bg-brand-soft text-brand"
                                  : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <ItemIcon
                                  aria-hidden="true"
                                  className={cn("size-4 shrink-0", active && "text-brand")}
                                />
                                <span className="truncate">{item.label}</span>
                              </span>
                              {item.dirty && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-brand"
                                  aria-label="有未保存更改"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </nav>

                <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-paper)]">
                  <ScrollArea className="min-h-0 flex-1">
                    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4">
                      {children}
                    </div>
                  </ScrollArea>
                </div>
              </div>
            )}

            {hasFooter && (
              <DialogFooter
                data-testid="settings-footer"
                className={cn(
                  "shrink-0 flex-row items-center gap-2 border-t border-border bg-[var(--surface-sunken)] px-5 py-3",
                  dirty ? "justify-between" : "justify-end",
                )}
              >
                {renderDirtyFooterContent()}
              </DialogFooter>
            )}
          </DialogPopup>
        </Dialog>
      )}

      <AlertDialog
        open={confirmLeaveOpen}
        onOpenChange={(next) => {
          if (!next) {
            setConfirmLeaveOpen(false);
            if (!closingFromDiscardRef.current) {
              pendingConfirmActionRef.current = null;
              shouldRestoreFocusRef.current = true;
            }
          }
        }}
      >
        <AlertDialogPopup
          data-testid="settings-dirty-leave-dialog"
          finalFocus={() => {
            if (closingFromDiscardRef.current) {
              closingFromDiscardRef.current = false;
              if (!shouldRestoreFocusRef.current) {
                return false;
              }
              return resolveSafeDialogFinalFocus(previousFocusRef.current);
            }
            return true;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的更改？</AlertDialogTitle>
            <AlertDialogDescription>
              当前设置中有尚未保存的更改，关闭后这些修改将会丢失。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="settings-dirty-stay-btn"
                />
              }
            >
              继续编辑
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              data-testid="settings-dirty-discard-btn"
              onClick={handleConfirmDiscardAndClose}
            >
              放弃并关闭
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsCloseContext.Provider>
  );
}
