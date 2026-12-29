"use client";

import { Select as SelectPrimitive } from "@base-ui/react/select";
import { cva, type VariantProps } from "class-variance-authority";
import {
  ChevronDownIcon,
  ChevronsUpDownIcon,
  ChevronUpIcon,
} from "lucide-react";
import type * as React from "react";
import { cn } from "../../lib/utils.ts";
import { ScrollArea } from "./scroll-area.tsx";

export const Select: typeof SelectPrimitive.Root = SelectPrimitive.Root;

export const selectTriggerVariants = cva(
  "relative inline-flex min-h-8 w-full min-w-32 select-none items-center justify-between gap-2 rounded-lg border border-input bg-background px-3 text-left text-sm text-foreground outline-none transition-colors pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 aria-invalid:border-destructive data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    defaultVariants: {
      size: "default",
    },
    variants: {
      size: {
        default: "",
        lg: "min-h-9",
        sm: "min-h-7 gap-1 px-2 text-xs",
      },
    },
  },
);

export const selectTriggerIconClassName = "size-4 opacity-70";

export function SelectTrigger({
  className,
  size = "default",
  iconClassName,
  children,
  ...props
}: SelectPrimitive.Trigger.Props &
  VariantProps<typeof selectTriggerVariants> & {
    iconClassName?: string;
  }): React.ReactElement {
  return (
    <SelectPrimitive.Trigger
      className={cn(selectTriggerVariants({ size }), className)}
      data-slot="select-trigger"
      {...props}
    >
      {children}
      <SelectPrimitive.Icon data-slot="select-icon">
        <ChevronsUpDownIcon className={iconClassName ?? selectTriggerIconClassName} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectValue({
  className,
  ...props
}: SelectPrimitive.Value.Props): React.ReactElement {
  return (
    <SelectPrimitive.Value
      className={cn(
        "flex-1 truncate data-placeholder:text-muted-foreground",
        className,
      )}
      data-slot="select-value"
      {...props}
    />
  );
}

export function SelectPopup({
  className,
  positionerClassName,
  children,
  side = "bottom",
  sideOffset = 4,
  align = "start",
  alignOffset = 0,
  alignItemWithTrigger = true,
  anchor,
  portalProps,
  ...props
}: SelectPrimitive.Popup.Props & {
  portalProps?: SelectPrimitive.Portal.Props;
  positionerClassName?: string;
  side?: SelectPrimitive.Positioner.Props["side"];
  sideOffset?: SelectPrimitive.Positioner.Props["sideOffset"];
  align?: SelectPrimitive.Positioner.Props["align"];
  alignOffset?: SelectPrimitive.Positioner.Props["alignOffset"];
  alignItemWithTrigger?: SelectPrimitive.Positioner.Props["alignItemWithTrigger"];
  anchor?: SelectPrimitive.Positioner.Props["anchor"];
}): React.ReactElement {
  return (
    <SelectPrimitive.Portal {...portalProps}>
      <SelectPrimitive.Positioner
        align={align}
        alignItemWithTrigger={alignItemWithTrigger}
        alignOffset={alignOffset}
        anchor={anchor}
        className={cn("z-[var(--z-fullscreen)] select-none", positionerClassName)}
        data-slot="select-positioner"
        side={side}
        sideOffset={sideOffset}
      >
        <SelectPrimitive.Popup
          className="origin-(--transform-origin) text-foreground outline-none"
          data-slot="select-popup"
          {...props}
        >
          <SelectPrimitive.ScrollUpArrow
            className="top-0 z-[var(--z-panel)] flex h-6 w-full cursor-default items-center justify-center border-b border-border bg-popover"
            data-slot="select-scroll-up-arrow"
          >
            <ChevronUpIcon className="relative size-4" />
          </SelectPrimitive.ScrollUpArrow>
          <div className="relative h-full min-w-(--anchor-width) rounded-lg border border-border bg-popover shadow-elev-3">
            <ScrollArea
              className={cn("max-h-(--available-height)", !alignItemWithTrigger && "h-auto")}
              viewportProps={{
                render: <SelectPrimitive.List data-slot="select-list" />,
                className: cn("max-h-(--available-height) p-1", className),
                tabIndex: -1,
              }}
              overscrollContain
            >
              {children}
            </ScrollArea>
          </div>
          <SelectPrimitive.ScrollDownArrow
            className="bottom-0 z-[var(--z-panel)] flex h-6 w-full cursor-default items-center justify-center border-t border-border bg-popover"
            data-slot="select-scroll-down-arrow"
          >
            <ChevronDownIcon className="relative size-4" />
          </SelectPrimitive.ScrollDownArrow>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  value,
  ...props
}: SelectPrimitive.Item.Props): React.ReactElement {
  return (
    <SelectPrimitive.Item
      className={cn(
        "grid min-h-7 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1rem)] cursor-default grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-md py-1 ps-2 pe-3 text-sm outline-none data-disabled:pointer-events-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      data-slot="select-item"
      data-value={typeof value === "string" ? value : undefined}
      value={value}
      {...props}
    >
      <SelectPrimitive.ItemIndicator className="col-start-1">
        <svg
          aria-hidden="true"
          fill="none"
          height="24"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
          viewBox="0 0 24 24"
          width="24"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
        </svg>
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText className="wrap-anywhere col-start-2 min-w-0">
        {children}
      </SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}

const EMPTY_SELECT_SENTINEL = "__coss_empty__";

export interface SimpleSelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
}

export function SimpleSelect({
  options,
  value,
  onValueChange,
  placeholder,
  size = "default",
  disabled = false,
  className,
  popupClassName,
  align = "start",
  alignItemWithTrigger = false,
  id,
  title,
  leadingIcon,
  iconClassName,
  "aria-label": ariaLabel,
  "data-testid": testId,
  "data-field": dataField,
}: {
  options: SimpleSelectOption[];
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  size?: VariantProps<typeof selectTriggerVariants>["size"];
  disabled?: boolean;
  className?: string;
  popupClassName?: string;
  align?: SelectPrimitive.Positioner.Props["align"];
  alignItemWithTrigger?: boolean;
  id?: string;
  title?: string;
  leadingIcon?: React.ReactNode;
  iconClassName?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  "data-field"?: string;
}): React.ReactElement {
  const mapped = options.map((opt) => ({
    rawValue: opt.value,
    value: opt.value === "" ? EMPTY_SELECT_SENTINEL : opt.value,
    label: opt.label,
    disabled: opt.disabled,
  }));
  const mappedValue = value === "" ? EMPTY_SELECT_SENTINEL : value;
  const items = mapped.map((m) => ({ value: m.value, label: m.label }));

  return (
    <Select
      disabled={disabled}
      items={items}
      value={mappedValue}
      onValueChange={(next) => {
        if (next === null || next === undefined) return;
        const resolved = next === EMPTY_SELECT_SENTINEL ? "" : String(next);
        onValueChange(resolved);
      }}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        className={className}
        data-field={dataField}
        data-testid={testId}
        data-value={value}
        id={id}
        iconClassName={iconClassName}
        size={size}
        title={title}
      >
        {leadingIcon ? (
          <span className="inline-flex shrink-0 items-center" data-slot="select-leading-icon">
            {leadingIcon}
          </span>
        ) : null}
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectPopup
        align={align}
        alignItemWithTrigger={alignItemWithTrigger ?? false}
        className={popupClassName}
      >
        {mapped.map((opt) => (
          <SelectItem
            key={opt.rawValue || "__empty__"}
            data-value={opt.rawValue}
            disabled={opt.disabled}
            value={opt.value}
          >
            {opt.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export { SelectPrimitive, SelectPopup as SelectContent };
