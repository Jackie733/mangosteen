import { Fragment, useEffect, useId, useState } from "react";
import { Wrench } from "lucide-react";
import type { ReviewFinding } from "../../../core/types.ts";
import { classifyMarkdownHref } from "../../lib/markdownLinks.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Label } from "../ui/label.tsx";
import { useFileLinkHandler } from "./FileLinkContext.tsx";

function severityMeta(severity: ReviewFinding["severity"]): {
  variant: "error" | "warning" | "secondary";
  label: string;
} {
  if (severity === "high") return { variant: "error", label: "高" };
  if (severity === "medium") return { variant: "warning", label: "中" };
  return { variant: "secondary", label: "低" };
}

function FindingTitleRow({ finding, htmlFor }: { finding: ReviewFinding; htmlFor?: string }) {
  const sev = severityMeta(finding.severity);
  const content = (
    <>
      <Badge size="sm" variant={sev.variant}>
        {sev.label}
      </Badge>
      <span className="font-medium text-foreground">{finding.title}</span>
    </>
  );
  if (htmlFor) {
    return (
      <Label htmlFor={htmlFor} className="flex cursor-pointer flex-wrap items-center gap-1.5 text-xs sm:text-xs">
        {content}
      </Label>
    );
  }
  return <div className="flex flex-wrap items-center gap-1.5 text-xs">{content}</div>;
}

function FindingSupplementary({ finding }: { finding: ReviewFinding }) {
  const openFileLink = useFileLinkHandler();
  const detail = finding.detail?.trim() ?? "";
  const suggestion = finding.suggestion?.trim() ?? "";
  return (
    <>
      {detail && <p className="mt-1 leading-relaxed text-muted-foreground">{detail}</p>}
      {suggestion && suggestion !== detail && (
        <p className="mt-1 leading-relaxed text-foreground/85">建议：{suggestion}</p>
      )}
      {finding.files && finding.files.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
          {finding.files.map((rawFile, idx) => {
            const classified = openFileLink ? classifyMarkdownHref(rawFile) : null;
            return (
              <Fragment key={`${rawFile}-${idx}`}>
                {idx > 0 && <span aria-hidden="true">·</span>}
                {classified?.kind === "file" && openFileLink ? (
                  <button
                    type="button"
                    data-file-link={classified.path}
                    title={`在右侧边栏查看 ${rawFile}`}
                    className="console-link text-left font-mono text-[11px]"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openFileLink(classified);
                    }}
                  >
                    {rawFile}
                  </button>
                ) : (
                  <span>{rawFile}</span>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </>
  );
}

export function ReviewFindingsList({
  messageId,
  findings,
  disabled = false,
  onAskFixFindings,
}: {
  messageId: string;
  findings: ReviewFinding[];
  disabled?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
}) {
  const idPrefix = useId();
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(findings.map((_, idx) => idx)),
  );
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedIndices(new Set(findings.map((_, idx) => idx)));
  }, [messageId, findings.length]);

  if (findings.length === 0) return null;

  const isMulti = findings.length > 1;
  const selectedCount = selectedIndices.size;
  const allSelected = selectedCount === findings.length;
  const someSelected = selectedCount > 0 && !allSelected;
  const isBusy = disabled || submittingKey !== null;

  const handleDispatch = async (targets: ReviewFinding[], key: string) => {
    if (targets.length === 0 || isBusy) return;
    setSubmittingKey(key);
    try {
      await onAskFixFindings(targets);
    } finally {
      setSubmittingKey(null);
    }
  };

  if (!isMulti) {
    const f = findings[0]!;
    return (
      <div
        className="mt-3 border-t border-border/60 pt-3"
        data-testid={`review-findings-${messageId}`}
      >
        <div className="flex items-start justify-between gap-3 text-xs">
          <div className="min-w-0 flex-1">
            <FindingTitleRow finding={f} />
            <FindingSupplementary finding={f} />
          </div>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={isBusy}
            loading={submittingKey === "item-0"}
            data-testid={`review-fix-item-${messageId}-0`}
            onClick={() => void handleDispatch([f], "item-0")}
          >
            <Wrench aria-hidden="true" className="size-3" />
            <span>让主程修复</span>
          </Button>
        </div>
      </div>
    );
  }

  const toggleAll = (checked: boolean) => {
    if (checked) {
      setSelectedIndices(new Set(findings.map((_, idx) => idx)));
    } else {
      setSelectedIndices(new Set());
    }
  };

  const toggleOne = (index: number, checked: boolean) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (checked) next.add(index);
      else next.delete(index);
      return next;
    });
  };

  const selectedFindings = findings.filter((_, idx) => selectedIndices.has(idx));

  return (
    <div
      className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3"
      data-testid={`review-findings-${messageId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <Label className="cursor-pointer gap-2 text-xs font-normal text-muted-foreground select-none sm:text-xs">
          <Checkbox
            checked={allSelected}
            indeterminate={someSelected}
            disabled={isBusy}
            aria-label="全选审查问题"
            data-testid={`review-select-all-${messageId}`}
            onCheckedChange={(checked) => toggleAll(checked === true)}
          />
          <span>
            已选 {selectedCount}/{findings.length} 项
          </span>
        </Label>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={isBusy || selectedCount === 0}
          loading={submittingKey === "batch"}
          data-testid={`review-fix-selected-${messageId}`}
          onClick={() => void handleDispatch(selectedFindings, "batch")}
        >
          <Wrench aria-hidden="true" className="size-3" />
          <span>
            {allSelected
              ? `全部让主程修复 (${findings.length})`
              : `让主程修复所选 (${selectedCount})`}
          </span>
        </Button>
      </div>

      {/* Flat hairline-divided finding rows (no nested cards inside reviewer surface) */}
      <div className="divide-y divide-border/50">
        {findings.map((f, idx) => {
          const isSelected = selectedIndices.has(idx);
          const checkboxId = `${idPrefix}-finding-${idx}`;
          const itemKey = `item-${idx}`;
          return (
            <div
              key={`${f.id}-${idx}`}
              className="flex items-start justify-between gap-3 py-2.5 text-xs first:pt-1 last:pb-0"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Checkbox
                  id={checkboxId}
                  checked={isSelected}
                  disabled={isBusy}
                  className="mt-0.5"
                  data-testid={`review-finding-checkbox-${messageId}-${idx}`}
                  onCheckedChange={(checked) => toggleOne(idx, checked === true)}
                />
                <div className={cn("min-w-0 flex-1 transition-opacity", !isSelected && "opacity-55")}>
                  <FindingTitleRow finding={f} htmlFor={checkboxId} />
                  <FindingSupplementary finding={f} />
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                loading={submittingKey === itemKey}
                title="仅让主程修复此项"
                data-testid={`review-fix-item-${messageId}-${idx}`}
                onClick={() => void handleDispatch([f], itemKey)}
              >
                <span>修复此项</span>
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
