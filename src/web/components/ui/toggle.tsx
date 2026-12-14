"use client";

import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../../lib/utils.ts";

export const toggleVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-transparent font-medium text-sm outline-none transition-[color,background-color,border-color,box-shadow] hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 data-pressed:bg-accent data-pressed:text-foreground [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default: "h-8 min-w-8 px-2",
        lg: "h-9 min-w-9 px-2.5",
        sm: "h-7 min-w-7 rounded-md px-1.5 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-6 min-w-6 rounded-md px-1 text-xs [&_svg:not([class*='size-'])]:size-3.5",
      },
      variant: {
        default: "bg-transparent text-muted-foreground",
        outline:
          "border-input bg-popover text-muted-foreground shadow-xs/5 hover:bg-accent/50 data-pressed:border-border data-pressed:bg-accent data-pressed:text-foreground dark:bg-input/32",
      },
    },
  },
);

export function Toggle({
  className,
  variant,
  size,
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>): React.ReactElement {
  return (
    <TogglePrimitive
      className={cn(toggleVariants({ className, size, variant }))}
      data-slot="toggle"
      {...props}
    />
  );
}

export { TogglePrimitive };
