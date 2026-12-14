import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

export function ChatTypingIndicator({
  label,
  trailing,
  className,
}: {
  label: string;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="status"
      data-slot="chat-typing-indicator"
      data-testid="chat-typing-indicator"
      className={cn("flex items-center gap-2.5 py-1", className)}
    >
      <div
        aria-hidden="true"
        className="flex items-center gap-1 rounded-full bg-brand-soft px-2.5 py-1.5"
      >
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-brand motion-reduce:animate-none" />
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-brand [animation-delay:160ms] motion-reduce:animate-none" />
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-brand [animation-delay:320ms] motion-reduce:animate-none" />
      </div>
      <span className="min-w-0 text-xs text-muted-foreground">{label}</span>
      {trailing}
    </div>
  );
}
