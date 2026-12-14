import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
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
        <DialogHeader className="shrink-0 border-b border-border/70 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5 pe-8">
            <DialogTitle className="flex min-w-0 items-center gap-2 text-base">
              <HeaderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{title}</span>
            </DialogTitle>
            {headerBadge}
          </div>
          <DialogDescription className="sr-only">
            {currentMeta?.description || title}
          </DialogDescription>
        </DialogHeader>

        {bodyOverride ? (
          <ScrollArea className="min-h-0 flex-1 bg-background" scrollFade>
            <div className="p-5">{bodyOverride}</div>
          </ScrollArea>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
            <nav
              aria-label={`${title}导航`}
              data-testid="settings-sidebar-nav"
              className="shrink-0 overflow-x-auto border-b border-border/70 bg-muted/30 px-3 py-2 md:w-48 md:overflow-y-auto md:border-b-0 md:border-e md:p-3"
            >
              <div className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-4">
                {groups.map((group, groupIndex) => (
                  <div
                    key={group.title ?? groupIndex}
                    className="flex items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
                  >
                    {group.title && (
                      <span className="hidden px-2.5 pb-1 text-[11px] font-medium text-muted-foreground md:block">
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
                            "flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring md:w-full",
                            active
                              ? "bg-background text-foreground shadow-2xs ring-1 ring-border/80"
                              : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <ItemIcon
                              aria-hidden="true"
                              className={cn("size-3.5 shrink-0", active && "text-brand")}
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

            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
              <ScrollArea className="min-h-0 flex-1" scrollFade>
                <div className="flex flex-col gap-5 p-5">
                  {currentMeta && (
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3.5">
                      <div className="min-w-0 flex flex-col gap-0.5">
                        <h3 className="text-sm font-semibold text-foreground">{currentMeta.label}</h3>
                        <p className="text-xs text-muted-foreground">{currentMeta.description}</p>
                      </div>
                      {sectionAction}
                    </div>
                  )}
                  {children}
                </div>
              </ScrollArea>
            </div>
          </div>
        )}

        {footer && (
          <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t border-border/70 bg-background px-4 py-3 sm:px-5">
            {footer}
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
