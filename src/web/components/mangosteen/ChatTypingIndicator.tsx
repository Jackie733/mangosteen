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
        className="flex items-center gap-1 rounded-2xl rounded-es-md bg-muted/80 px-2.5 py-2"
      >
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-muted-foreground motion-reduce:animate-none" />
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-muted-foreground [animation-delay:160ms] motion-reduce:animate-none" />
        <span className="discuss-typing-dot block size-1.5 rounded-full bg-muted-foreground [animation-delay:320ms] motion-reduce:animate-none" />
      </div>
      <span className="min-w-0 text-xs text-muted-foreground">{label}</span>
      {trailing}
    </div>
  );
}
