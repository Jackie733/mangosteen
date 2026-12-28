import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { resolveSafeDialogFinalFocus } from "../../lib/focusTrap.ts";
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
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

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
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const closingFromDiscardRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  if (open && !prevOpenRef.current) {
    previousFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  prevOpenRef.current = open;

  useEffect(() => {
    if (!open && confirmLeaveOpen) {
      setConfirmLeaveOpen(false);
    }
  }, [open, confirmLeaveOpen]);

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && dirty) {
      setConfirmLeaveOpen(true);
      return;
    }
    onOpenChange(nextOpen);
  };

  const handleConfirmDiscardAndClose = () => {
    closingFromDiscardRef.current = true;
    setConfirmLeaveOpen(false);
    onDiscard?.();
    onOpenChange(false);
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleDialogOpenChange}>
        <DialogPopup
          data-testid={testId}
          data-layout="full-canvas"
          finalFocus={() => resolveSafeDialogFinalFocus(previousFocusRef.current)}
          className={cn(
            "max-h-[min(800px,calc(100dvh-144px))] min-h-[360px] max-w-[1120px] md:h-[min(800px,calc(100dvh-144px))] md:w-[min(1120px,calc(100vw-48px))] md:rounded-2xl md:shadow-[var(--elev-3)]",
            dialogClassName,
          )}
        >
          <DialogHeader className="shrink-0 border-b border-border bg-[var(--surface-paper)] px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2 pe-8">
              <DialogTitle className="flex min-w-0 items-center gap-2 text-lg">
                <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{title}</span>
              </DialogTitle>
              {headerBadge}
            </div>
            <DialogDescription className="sr-only">
              {currentMeta?.label || title}
            </DialogDescription>
          </DialogHeader>

          {bodyOverride ? (
            <ScrollArea className="min-h-0 flex-1 bg-[var(--surface-paper)]">
              <div className="mx-auto w-full max-w-3xl p-4 md:px-8 md:py-6">{bodyOverride}</div>
            </ScrollArea>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
              <nav
                aria-label={`${title}导航`}
                data-testid="settings-sidebar-nav"
                className="shrink-0 overflow-x-auto border-b border-border bg-[var(--surface-navigator)] px-3 py-2 md:w-56 md:overflow-y-auto md:border-b-0 md:border-e md:px-3 md:py-4 lg:w-60"
              >
                <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-4">
                  {groups.map((group, groupIndex) => (
                    <div
                      key={group.title ?? groupIndex}
                      className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-1"
                    >
                      {group.title && (
                        <span className="hidden px-2.5 pb-1 text-xs font-medium text-muted-foreground md:block">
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
                              "flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring md:w-full",
                              active
                                ? "border-brand/20 bg-brand-soft text-brand"
                                : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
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
                  <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4 md:px-8 md:py-6">
                    {currentMeta && (
                      <div className="hidden border-b border-border/70 pb-3 md:flex md:items-center md:justify-between">
                        <h3 className="text-base font-semibold text-foreground">{currentMeta.label}</h3>
                      </div>
                    )}
                    {children}
                  </div>
                </ScrollArea>
              </div>
            </div>
          )}

          {footer && (
            <DialogFooter
              className={cn(
                "shrink-0 flex-row items-center gap-2 border-t border-border bg-[var(--surface-sunken)] px-5 py-3",
                dirty ? "justify-between" : "justify-end",
              )}
            >
              {dirty && (
                <span
                  data-testid="settings-dirty-indicator"
                  className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground"
                >
                  <span aria-hidden="true" className="size-2 rounded-full bg-brand" />
                  <span>{dirtyMessage}</span>
                </span>
              )}
              <div className="flex items-center justify-end gap-2">{footer}</div>
            </DialogFooter>
          )}
        </DialogPopup>
      </Dialog>

      <AlertDialog
        open={confirmLeaveOpen}
        onOpenChange={(next) => {
          if (!next) setConfirmLeaveOpen(false);
        }}
      >
        <AlertDialogPopup
          data-testid="settings-dirty-leave-dialog"
          finalFocus={() => {
            if (closingFromDiscardRef.current) {
              closingFromDiscardRef.current = false;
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
    </>
  );
}
