import { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, FileDiff, GitMerge, Search, WrapText, X } from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import type { WorkspaceDeliveryController, WorkspaceDiffQueryState } from "../components/mangosteen/MangosteenWorkspace.tsx";
import {
  DIFF_COPY,
  DIFF_MINUS_SIGN,
  formatFileStatusLabel,
  resolveDiffComparison,
  resolveDiffEmptyState,
  resolveDiffScopeStats,
  resolveFileLineStats,
} from "../lib/diffLabels.ts";
import { DIFF_LINE_WINDOW, indexFilePatches, readPatchRows } from "../lib/taskDiff.ts";

function MobilePatchPreview({ body, wrap }: { body: string; wrap: boolean }) {
  const [expandedAll, setExpandedAll] = useState(false);
  const rows = useMemo(() => readPatchRows(body), [body]);
  const truncated = !expandedAll && rows.length > DIFF_LINE_WINDOW;
  const visibleRows = useMemo(
    () => (truncated ? rows.slice(0, DIFF_LINE_WINDOW) : rows),
    [rows, truncated],
  );
  return (
    <div className="bg-surface">
      <pre
        tabIndex={0}
        data-testid="mobile-diff-patch"
        data-wrap={wrap}
        className={`max-h-[52dvh] overflow-auto py-2 font-mono text-xs leading-5 ${
          wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
        }`}
      >
        {visibleRows.map((row, index) => {
          if (row.kind === "hunk" || row.kind === "note") {
            return (
              <span
                key={index}
                className={`block px-4 text-brand ${wrap ? "w-full" : "min-w-full w-fit"}`}
              >
                {row.text}
                {"\n"}
              </span>
            );
          }
          const prefix = row.kind === "add" ? "+" : row.kind === "delete" ? DIFF_MINUS_SIGN : " ";
          return (
            <span
              key={index}
              className={`block px-4 ${wrap ? "w-full" : "min-w-full w-fit"} ${
                row.kind === "add"
                  ? "bg-success/10 text-success-foreground"
                  : row.kind === "delete"
                    ? "bg-destructive/10 text-destructive"
                    : ""
              }`}
            >
              {prefix}
              {row.text}
              {"\n"}
            </span>
          );
        })}
      </pre>
      {truncated && (
        <div className="flex items-center justify-center border-t border-border py-2.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="mobile-diff-expand-lines"
            onClick={() => setExpandedAll(true)}
          >
            展开剩余 +{rows.length - DIFF_LINE_WINDOW} 行
          </Button>
        </div>
      )}
    </div>
  );
}

export function MobileDiffSheet({
  diffQuery,
  delivery,
  initialPath,
  onOpenDelivery,
}: {
  diffQuery: WorkspaceDiffQueryState;
  delivery: WorkspaceDeliveryController;
  initialPath?: string | null;
  onOpenDelivery?: (mode: "merge" | "pr" | "commit") => void;
}) {
  const { data, isLoading, isError, refetch } = diffQuery;
  const patches = useMemo(() => indexFilePatches(data?.observation), [data]);
  const [expanded, setExpanded] = useState<string | null>(initialPath ?? null);
  const [wrap, setWrap] = useState(false);
  const [search, setSearch] = useState("");

  if (isError && !data) {
    return (
      <div role="alert" className="flex flex-col items-center gap-3 p-6 text-center">
        <p className="text-sm text-muted-foreground">无法读取代码变更。</p>
        <Button type="button" variant="outline" onClick={refetch}>
          重试
        </Button>
      </div>
    );
  }
  if (isLoading && !data) {
    return (
      <p role="status" className="p-6 text-center text-sm text-muted-foreground">
        正在读取变更…
      </p>
    );
  }
  if (!data) return null;

  const { diffStats, observation } = data;
  const comparison = resolveDiffComparison({
    branch: data.branch,
    baseBranch: data.baseBranch,
    baseHead: data.baseHead,
    branchMode: data.branchMode,
    isWorktree: data.isWorktree,
    filesScope: observation.filesScope,
  });
  const scopeStats = resolveDiffScopeStats({
    stats: diffStats,
    displayedFilesCount: observation.files.length,
    filesTruncated: false,
    diffTruncated: observation.diffTruncated,
  });
  const emptyState = resolveDiffEmptyState({
    diffStatus: observation.diffStatus,
    diffReason: observation.diffReason,
    comparison,
  });
  const query = search.trim().toLowerCase();
  const shownFiles = query
    ? observation.files.filter((file) => file.path.toLowerCase().includes(query))
    : observation.files;

  const canDeliver =
    delivery.view.canMergeToTarget ||
    delivery.view.canCreateOrUpdatePr ||
    delivery.view.canCommitBranch;
  const defaultDeliveryMode: "merge" | "pr" | "commit" = delivery.view.canMergeToTarget
    ? "merge"
    : delivery.view.canCreateOrUpdatePr
      ? "pr"
      : "commit";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        data-testid="mobile-diff-comparison"
        title={comparison.directionLabel}
        aria-label={comparison.ariaLabel}
        className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-surface px-4 py-2 text-xs"
      >
        <span className="inline-flex min-w-0 max-w-[46%] items-center gap-1">
          <span className="shrink-0 text-muted-foreground">{comparison.baseRole}</span>
          <span className="truncate font-mono font-medium text-foreground" title={comparison.baseLabel}>
            {comparison.baseLabel}
          </span>
        </span>
        <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        <span className="inline-flex min-w-0 max-w-[46%] items-center gap-1">
          <span className="shrink-0 text-muted-foreground">{comparison.candidateRole}</span>
          <span className="truncate font-mono font-medium text-foreground" title={comparison.candidateLabel}>
            {comparison.candidateLabel}
          </span>
        </span>
      </div>

      <div
        data-testid="mobile-diff-summary"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2.5 text-sm font-medium tabular-nums"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span data-testid="mobile-diff-file-count">{scopeStats.fileCountLabel}</span>
          {scopeStats.hasChanges && (
            <span
              data-testid="mobile-diff-stats"
              aria-label={scopeStats.ariaSummary}
              className="inline-flex items-center gap-2 font-mono text-xs"
            >
              <span className="text-success-foreground">{scopeStats.additionsLabel}</span>
              <span className="text-destructive">{scopeStats.deletionsLabel}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {observation.files.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant={wrap ? "secondary" : "ghost"}
              aria-pressed={wrap}
              aria-label="自动换行"
              data-testid="mobile-diff-wrap-toggle"
              className="min-h-9 shrink-0"
              onClick={() => setWrap((prev) => !prev)}
            >
              <WrapText aria-hidden="true" className="size-3.5" />
              <span>换行</span>
            </Button>
          )}
          {canDeliver && onOpenDelivery && (
            <Button
              type="button"
              size="xs"
              className="mobile-primary min-h-9 shrink-0 gap-1 px-3"
              onClick={() => onOpenDelivery(defaultDeliveryMode)}
            >
              <GitMerge className="size-3.5" aria-hidden />
              交付
            </Button>
          )}
        </div>
      </div>

      {observation.files.length > 5 && (
        <div className="shrink-0 border-b border-border px-4 py-2">
          <label className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs">
            <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="search"
              aria-label="搜索变更文件"
              placeholder="搜索文件…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-muted-foreground"
            />
            {search && (
              <button
                type="button"
                aria-label="清空文件搜索"
                onClick={() => setSearch("")}
                className="text-muted-foreground hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </label>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6" data-testid="mobile-diff-files">
        {observation.diffTruncated && (
          <p className="px-4 pt-2 text-xs text-warning">{DIFF_COPY.remoteTruncatedNotice}</p>
        )}

        {!observation.files.length && (
          <div
            role="status"
            data-testid={emptyState.kind === "unavailable" ? "mobile-diff-unavailable" : "mobile-diff-empty"}
            className="flex flex-col items-center gap-1 px-4 py-8 text-center"
          >
            <FileDiff aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
            <p className="text-sm font-medium text-foreground">{emptyState.title}</p>
            <p className="text-xs text-muted-foreground">{emptyState.description}</p>
          </div>
        )}

        {observation.files.length > 0 && shownFiles.length === 0 && (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">无匹配文件</p>
        )}

        {shownFiles.map((file) => {
          const patch = patches.get(file.path);
          const lineStats = resolveFileLineStats(file, patch);
          const open = expanded === file.path;
          const statusTone =
            file.status === "A" || file.status === "??"
              ? "text-success-foreground"
              : file.status === "D"
                ? "text-destructive"
                : "text-muted-foreground";
          return (
            <div key={file.path} className="border-t border-border first:border-t-0">
              <button
                type="button"
                onClick={() => setExpanded(open ? null : file.path)}
                aria-expanded={open}
                className="flex min-h-12 w-full min-w-0 items-center gap-2 px-4 py-3 text-left font-mono text-sm"
              >
                <ChevronDown aria-hidden="true" className={`size-4 shrink-0 ${open ? "" : "-rotate-90"}`} />
                <span
                  title={formatFileStatusLabel(file.status)}
                  className={`shrink-0 rounded bg-surface px-1.5 py-0.5 text-xs font-semibold ${statusTone}`}
                >
                  {file.status}
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
                {lineStats?.hasStats && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums">
                    {lineStats.additions > 0 && (
                      <span className="text-success-foreground">+{lineStats.additions}</span>
                    )}
                    {lineStats.deletions > 0 && (
                      <span className="text-destructive">
                        {DIFF_MINUS_SIGN}
                        {lineStats.deletions}
                      </span>
                    )}
                  </span>
                )}
              </button>
              {open &&
                (patch?.kind === "text" && patch.body ? (
                  <MobilePatchPreview key={file.path} body={patch.body} wrap={wrap} />
                ) : (
                  <p className="px-4 pb-3 text-xs text-muted-foreground">
                    {patch?.kind === "binary"
                      ? DIFF_COPY.binaryFile
                      : patch?.kind === "omitted"
                        ? DIFF_COPY.omittedFile
                        : observation.diffTruncated
                          ? DIFF_COPY.truncatedPatch
                          : DIFF_COPY.noPatchPreview}
                  </p>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
