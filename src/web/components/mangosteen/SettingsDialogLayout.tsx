import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";

export interface SettingsNavItem<T extends string = string> {
  id: T;
  label: string;
  description: string;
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
  sectionAction,
  dialogClassName,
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
  sectionAction?: ReactNode;
  dialogClassName?: string;
  /** Optional full-body replacement (e.g. loading or uninitialized project state). */
  bodyOverride?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const allItems = groups.flatMap((group) => group.items);
  const currentMeta = allItems.find((item) => item.id === activeSection) ?? allItems[0];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid={testId}
        className={cn("h-[min(640px,84vh)] sm:max-w-3xl", dialogClassName)}
      >
        <DialogHeader className="shrink-0 border-b px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5 pe-8">
            <DialogTitle className="flex min-w-0 items-center gap-2.5 text-base">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border bg-muted text-foreground">
                <HeaderIcon className="size-4" />
              </span>
              <span className="truncate">{title}</span>
            </DialogTitle>
            {headerBadge}
          </div>
        </DialogHeader>

        {bodyOverride ? (
          <DialogPanel className="bg-muted/30 p-4 sm:p-5">{bodyOverride}</DialogPanel>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
            <nav
              aria-label={`${title}导航`}
              data-testid="settings-sidebar-nav"
              className="shrink-0 overflow-x-auto border-b bg-muted/25 px-3 py-2 md:w-48 md:overflow-y-auto md:border-b-0 md:border-e md:p-3"
            >
              <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-4">
                {groups.map((group, groupIndex) => (
                  <div
                    key={group.title ?? groupIndex}
                    className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-1"
                  >
                    {group.title && (
                      <span className="hidden px-2.5 pb-0.5 text-[11px] font-medium text-muted-foreground md:block">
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
                            "flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors md:w-full",
                            active
                              ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                              : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <ItemIcon className="size-3.5 shrink-0" />
                            <span className="truncate">{item.label}</span>
                          </span>
                          {item.dirty && (
                            <span
                              className="size-1.5 shrink-0 rounded-full bg-primary"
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

            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted/35">
              <DialogPanel className="space-y-4 p-4 sm:p-5">
                {currentMeta && (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <h3 className="text-sm font-semibold text-foreground">{currentMeta.label}</h3>
                      <p className="text-xs text-muted-foreground">{currentMeta.description}</p>
                    </div>
                    {sectionAction}
                  </div>
                )}
                {children}
              </DialogPanel>
            </div>
          </div>
        )}

        {footer && (
          <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t bg-background px-4 py-3 sm:px-5">
            {footer}
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
