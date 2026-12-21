import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, RotateCcw, Wrench, X } from "lucide-react";
import type { ReviewFinding, ReviewFindingDisposition } from "../../../core/types.ts";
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

function defaultSelectedFindingIndices(findings: readonly ReviewFinding[]): Set<number> {
  const next = new Set<number>();
  findings.forEach((f, idx) => {
    if (f.disposition !== "waived" && f.severity === "high") {
      next.add(idx);
    }
  });
  return next;
}

function FindingTitleRow({
  finding,
  htmlFor,
  waived = false,
}: {
  finding: ReviewFinding;
  htmlFor?: string;
  waived?: boolean;
}) {
  const sev = severityMeta(finding.severity);
  const content = (
    <span className="min-w-0 leading-5">
      <Badge size="sm" variant={waived ? "secondary" : sev.variant} className="me-2 align-text-bottom">
        {waived ? "已忽略" : sev.label}
      </Badge>
      <span className={cn("font-medium text-foreground", waived && "line-through text-muted-foreground")}>
        {finding.title}
      </span>
    </span>
  );
  if (htmlFor && !waived) {
    return (
      <Label htmlFor={htmlFor} className="block cursor-pointer text-sm">
        {content}
      </Label>
    );
  }
  return <div className="text-sm">{content}</div>;
}

function hasFindingSupplementary(finding: ReviewFinding): boolean {
  return Boolean(
    finding.detail?.trim() ||
      finding.suggestion?.trim() ||
      (finding.files && finding.files.length > 0),
  );
}

function FindingSupplementary({ finding }: { finding: ReviewFinding }) {
  const openFileLink = useFileLinkHandler();
  const detail = finding.detail?.trim() ?? "";
  const suggestion = finding.suggestion?.trim() ?? "";
  return (
    <>
      {detail && <p className="mt-1.5 text-xs leading-relaxed text-foreground/80">{detail}</p>}
      {suggestion && suggestion !== detail && (
        <div className="mt-2 border-s-2 border-border ps-2.5 text-xs leading-relaxed text-muted-foreground">
          <span className="font-medium text-foreground/85">建议：</span>
          <span>{suggestion}</span>
        </div>
      )}
      {finding.files && finding.files.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {finding.files.map((rawFile, idx) => {
            const classified = openFileLink ? classifyMarkdownHref(rawFile) : null;
            if (classified?.kind === "file" && openFileLink) {
              return (
                <button
                  key={`${rawFile}-${idx}`}
                  type="button"
                  data-file-link={classified.path}
                  title={`在右侧边栏查看 ${rawFile}`}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground transition-colors hover:border-border hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openFileLink(classified);
                  }}
                >
                  <FileCode2 aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                  <span className="truncate">{rawFile}</span>
                </button>
              );
            }
            return (
              <span
                key={`${rawFile}-${idx}`}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground"
              >
                <FileCode2 aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                <span className="truncate">{rawFile}</span>
              </span>
            );
          })}
        </div>
      )}
    </>
  );
}

export function ReviewFindingsList({
  messageId,
  reviewId,
  findings,
  disabled = false,
  onAskFixFindings,
  onUpdateFindingDisposition,
}: {
  messageId: string;
  reviewId?: string;
  findings: ReviewFinding[];
  disabled?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
  onUpdateFindingDisposition?: (input: {
    messageId: string;
    reviewId?: string;
    findingId: string;
    findingIndex: number;
    disposition: ReviewFindingDisposition;
  }) => Promise<void> | void;
}) {
  const idPrefix = useId();
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => defaultSelectedFindingIndices(findings),
  );
  const [expandedWaivedIndices, setExpandedWaivedIndices] = useState<Set<number>>(() => new Set());
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedIndices(defaultSelectedFindingIndices(findings));
    setExpandedWaivedIndices(new Set());
  }, [messageId, findings.length]);

  // Drop waived findings from current selection and collapse restored findings without disturbing other state.
  useEffect(() => {
    setSelectedIndices((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const idx of prev) {
        if (findings[idx] && findings[idx]!.disposition !== "waived") {
          next.add(idx);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setExpandedWaivedIndices((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const idx of prev) {
        if (findings[idx]?.disposition === "waived") {
          next.add(idx);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [findings]);

  const toggleWaivedDetail = (idx: number) => {
    setExpandedWaivedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  if (findings.length === 0) return null;

  const isMulti = findings.length > 1;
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

  const handleToggleDisposition = async (finding: ReviewFinding, idx: number) => {
    if (!onUpdateFindingDisposition || isBusy) return;
    const nextDisposition: ReviewFindingDisposition = finding.disposition === "waived" ? "open" : "waived";
    const key = `waive-${idx}`;
    setSubmittingKey(key);
    try {
      await onUpdateFindingDisposition({
        messageId,
        reviewId,
        findingId: finding.id,
        findingIndex: idx,
        disposition: nextDisposition,
      });
    } finally {
      setSubmittingKey(null);
    }
  };

  if (!isMulti) {
    const f = findings[0]!;
    const isWaived = f.disposition === "waived";
    const hasDetails = hasFindingSupplementary(f);
    const isWaivedExpanded = isWaived && expandedWaivedIndices.has(0);
    return (
      <div
        className={cn(
          "border-t border-border/80 px-4 transition-colors",
          isWaived ? "py-2.5" : "bg-background/55 py-3",
        )}
        data-testid={`review-findings-${messageId}`}
      >
        <div
          className="flex items-start justify-between gap-3 text-xs"
          data-waived={isWaived ? "true" : "false"}
        >
          <div className={cn("min-w-0 flex-1 transition-opacity", isWaived && "opacity-65")}>
            <FindingTitleRow finding={f} waived={isWaived} />
            {(!isWaived || isWaivedExpanded) && <FindingSupplementary finding={f} />}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isWaived && hasDetails && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={isWaivedExpanded}
                title={isWaivedExpanded ? "收起已忽略项详情" : "展开查看已忽略项详情"}
                data-testid={`review-waive-toggle-${messageId}-0`}
                onClick={() => toggleWaivedDetail(0)}
              >
                {isWaivedExpanded ? (
                  <ChevronDown aria-hidden="true" className="size-3" />
                ) : (
                  <ChevronRight aria-hidden="true" className="size-3" />
                )}
                <span>{isWaivedExpanded ? "收起" : "详情"}</span>
              </Button>
            )}
            {onUpdateFindingDisposition && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                loading={submittingKey === "waive-0"}
                title={isWaived ? "恢复该审查项" : "忽略此项（后续复审不再重提）"}
                data-testid={`review-waive-item-${messageId}-0`}
                onClick={() => void handleToggleDisposition(f, 0)}
              >
                {isWaived ? <RotateCcw aria-hidden="true" className="size-3" /> : <X aria-hidden="true" className="size-3" />}
                <span>{isWaived ? "恢复" : "忽略"}</span>
              </Button>
            )}
            {!isWaived && (
              <Button
                type="button"
                size="xs"
                variant={f.severity === "high" ? "default" : "outline"}
                disabled={isBusy}
                loading={submittingKey === "item-0"}
                data-testid={`review-fix-item-${messageId}-0`}
                onClick={() => void handleDispatch([f], "item-0")}
              >
                <Wrench aria-hidden="true" className="size-3" />
                <span>让主程修复</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const openIndices: number[] = [];
  let hasOpenHigh = false;
  findings.forEach((f, idx) => {
    if (f.disposition !== "waived") {
      openIndices.push(idx);
      if (f.severity === "high") hasOpenHigh = true;
    }
  });
  const waivedCount = findings.length - openIndices.length;
  const selectedOpenIndices = openIndices.filter((idx) => selectedIndices.has(idx));
  const selectedCount = selectedOpenIndices.length;
  const allSelected = openIndices.length > 0 && selectedCount === openIndices.length;
  const someSelected = selectedCount > 0 && !allSelected;

  const toggleAll = (checked: boolean) => {
    if (checked) {
      setSelectedIndices(new Set(openIndices));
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

  const selectedFindings = selectedOpenIndices.map((idx) => findings[idx]!);

  return (
    <div
      className="flex flex-col border-t border-border/80"
      data-testid={`review-findings-${messageId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-background/45 px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Label className="cursor-pointer gap-2 text-xs font-normal text-muted-foreground select-none">
            <Checkbox
              checked={allSelected}
              indeterminate={someSelected}
              disabled={isBusy || openIndices.length === 0}
              aria-label="全选审查问题"
              data-testid={`review-select-all-${messageId}`}
              onCheckedChange={(checked) => toggleAll(checked === true)}
            />
            <span className="tabular-nums">
              已选 {selectedCount}/{openIndices.length} 项
              {waivedCount > 0 ? ` · 已忽略 ${waivedCount} 项` : ""}
            </span>
          </Label>
          {openIndices.length > 0 && !hasOpenHigh && selectedCount === 0 && (
            <span className="text-[11px] text-muted-foreground/80">
              中/低危默认不勾选，按需选择或忽略
            </span>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant={selectedCount > 0 ? "default" : "outline"}
          disabled={isBusy || selectedCount === 0}
          loading={submittingKey === "batch"}
          data-testid={`review-fix-selected-${messageId}`}
          onClick={() => void handleDispatch(selectedFindings, "batch")}
        >
          <Wrench aria-hidden="true" className="size-3" />
          <span>
            {allSelected
              ? `全部让主程修复 (${openIndices.length})`
              : `让主程修复所选 (${selectedCount})`}
          </span>
        </Button>
      </div>

      {/* Flat hairline-divided finding rows (no nested cards inside reviewer surface) */}
      <div className="divide-y divide-border/80">
        {findings.map((f, idx) => {
          const isWaived = f.disposition === "waived";
          const isSelected = !isWaived && selectedIndices.has(idx);
          const hasDetails = hasFindingSupplementary(f);
          const isWaivedExpanded = isWaived && expandedWaivedIndices.has(idx);
          const checkboxId = `${idPrefix}-finding-${idx}`;
          const itemKey = `item-${idx}`;
          const waiveKey = `waive-${idx}`;
          return (
            <div
              key={`${f.id}-${idx}`}
              className={cn(
                "group/finding flex items-start justify-between gap-3 px-4 text-xs transition-colors",
                isWaived ? "py-2.5" : "py-3",
                isSelected && "bg-background/70",
              )}
              data-waived={isWaived ? "true" : "false"}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Checkbox
                  id={checkboxId}
                  checked={isSelected}
                  disabled={isBusy || isWaived}
                  className="mt-0.5"
                  data-testid={`review-finding-checkbox-${messageId}-${idx}`}
                  onCheckedChange={(checked) => toggleOne(idx, checked === true)}
                />
                <div className={cn("min-w-0 flex-1 transition-opacity", isWaived && "opacity-65")}>
                  <FindingTitleRow finding={f} htmlFor={checkboxId} waived={isWaived} />
                  {(!isWaived || isWaivedExpanded) && <FindingSupplementary finding={f} />}
                </div>
              </div>
              <div
                className={cn(
                  "flex shrink-0 items-center gap-0.5 transition-opacity",
                  !isWaived &&
                    "opacity-75 group-hover/finding:opacity-100 group-focus-within/finding:opacity-100 [@media(hover:none)]:opacity-100",
                )}
              >
                {isWaived && hasDetails && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={isWaivedExpanded}
                    title={isWaivedExpanded ? "收起已忽略项详情" : "展开查看已忽略项详情"}
                    data-testid={`review-waive-toggle-${messageId}-${idx}`}
                    onClick={() => toggleWaivedDetail(idx)}
                  >
                    {isWaivedExpanded ? (
                      <ChevronDown aria-hidden="true" className="size-3" />
                    ) : (
                      <ChevronRight aria-hidden="true" className="size-3" />
                    )}
                    <span>{isWaivedExpanded ? "收起" : "详情"}</span>
                  </Button>
                )}
                {onUpdateFindingDisposition && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isBusy}
                    loading={submittingKey === waiveKey}
                    title={isWaived ? "恢复该审查项" : "忽略此项（后续复审不再重提）"}
                    data-testid={`review-waive-item-${messageId}-${idx}`}
                    onClick={() => void handleToggleDisposition(f, idx)}
                  >
                    {isWaived && <RotateCcw aria-hidden="true" className="size-3" />}
                    <span>{isWaived ? "恢复" : "忽略"}</span>
                  </Button>
                )}
                {!isWaived && (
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
                    <span>修复</span>
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
