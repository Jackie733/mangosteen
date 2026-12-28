import { useRef } from "react";
import { Button } from "../ui/button.tsx";
import { SelectionIsland } from "./conversation/SelectionIsland.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

export function PlanDocumentPreview({
  content,
  identity,
  disabled = false,
  onEdit,
  onAddQuote,
  onAskQuote,
}: {
  content: string;
  /** Binds a transient selection to the current project/task/plan content. */
  identity: string;
  disabled?: boolean;
  onEdit?: () => void;
  onAddQuote: (text: string) => boolean;
  onAskQuote?: (quoteText: string, question: string) => boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  return (
    <>
      <div
        ref={containerRef}
        data-testid="plan-document-preview"
      >
        {content.trim() ? (
          <MarkdownContent content={content} reading />
        ) : (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <p className="text-xs text-muted-foreground">plan.md 为空</p>
            {onEdit && !disabled && (
              <Button type="button" size="xs" variant="outline" onClick={onEdit}>
                编辑
              </Button>
            )}
          </div>
        )}
      </div>
      <SelectionIsland
        containerRef={containerRef}
        identity={identity}
        disabled={disabled}
        quoteButtonTestId="plan-quote-add-btn"
        testId="selection-island"
        onQuote={onAddQuote}
        onAsk={onAskQuote}
      />
    </>
  );
}
