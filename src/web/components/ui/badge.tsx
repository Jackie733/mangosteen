"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type React from "react";
import { cn } from "../../lib/utils.ts";

export const badgeVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded border border-transparent font-medium text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-3 [&_svg]:pointer-events-none [&_svg]:shrink-0 [button&,a&]:cursor-pointer",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default: "h-5 min-w-5 px-2",
        lg: "h-6 min-w-6 px-2 text-sm",
        sm: "h-5 min-w-5 px-1",
      },
      variant: {
        brand:
          "bg-brand-soft text-brand",
        default:
          "bg-primary text-primary-foreground [button&,a&]:hover:bg-primary/90",
        destructive:
          "bg-[var(--status-danger-solid)] text-[var(--status-danger-on-solid)] [button&,a&]:hover:opacity-90",
        error:
          "bg-[var(--status-danger-soft)] text-[var(--status-danger-text)]",
        info:
          "bg-[var(--status-info-soft)] text-[var(--status-info-text)]",
        outline:
          "border-border bg-background text-foreground [button&,a&]:hover:bg-accent",
        secondary:
          "bg-secondary text-muted-foreground [button&,a&]:hover:bg-secondary/80",
        success:
          "bg-success/10 text-success-foreground dark:bg-success/15",
        warning:
          "bg-warning/10 text-warning-foreground dark:bg-warning/15",
      },
    },
  },
);

export interface BadgeProps extends useRender.ComponentProps<"span"> {
  variant?: VariantProps<typeof badgeVariants>["variant"];
  size?: VariantProps<typeof badgeVariants>["size"];
}

export function Badge({
  className,
  variant,
  size,
  render,
  ...props
}: BadgeProps): React.ReactElement {
  const defaultProps = {
    className: cn(badgeVariants({ className, size, variant })),
    "data-slot": "badge",
  };

  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(defaultProps, props),
    render,
  });
}
