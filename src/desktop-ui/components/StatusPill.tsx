import type React from "react";
import { Badge, type BadgeProps } from "../../web/components/ui/badge.tsx";
import { cn } from "../../web/lib/utils.ts";
import type { StatusTone } from "../logic.ts";

export function toneToBadgeVariant(tone: StatusTone): BadgeProps["variant"] {
  switch (tone) {
    case "ok":
      return "success";
    case "warn":
      return "warning";
    case "err":
      return "error";
    case "info":
      return "info";
    default:
      return "secondary";
  }
}

export function toneToDotClass(tone: StatusTone): string {
  switch (tone) {
    case "ok":
      return "bg-[var(--status-success-raw)]";
    case "warn":
      return "bg-[var(--status-warning-raw)]";
    case "err":
      return "bg-[var(--status-danger-raw)]";
    case "info":
      return "bg-[var(--status-info-raw)]";
    default:
      return "bg-muted-foreground/50";
  }
}

export function toneToTextClass(tone: StatusTone): string {
  switch (tone) {
    case "ok":
      return "text-[var(--status-success-text)]";
    case "warn":
      return "text-[var(--status-warning-text)]";
    case "err":
      return "text-[var(--status-danger-text)]";
    case "info":
      return "text-[var(--status-info-text)]";
    default:
      return "text-muted-foreground";
  }
}

export function StatusDot({
  tone,
  className,
}: {
  tone: StatusTone;
  className?: string;
}): React.ReactElement {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-1.5 shrink-0 rounded-full", toneToDotClass(tone), className)}
    />
  );
}

export function StatusBadge({
  tone,
  children,
  className,
  size = "sm",
  title,
}: {
  tone: StatusTone;
  children: React.ReactNode;
  className?: string;
  size?: BadgeProps["size"];
  title?: string;
}): React.ReactElement {
  return (
    <Badge
      variant={toneToBadgeVariant(tone)}
      size={size}
      title={title}
      className={cn("font-medium", className)}
    >
      {children}
    </Badge>
  );
}
