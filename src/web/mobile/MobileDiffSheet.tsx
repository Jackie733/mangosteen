import { Fragment, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  FileDiff,
  GitMerge,
  MessageSquarePlus,
  Search,
  Send,
  Trash2,
  WrapText,
  X,
} from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import type {
  WorkspaceDeliveryController,
  WorkspaceDiffQueryState,
} from "../components/mangosteen/MangosteenWorkspace.tsx";
import { getCachedHighlighter, loadCodeHighlighter } from "../lib/codeHighlightLoader.ts";
import type { DiffLineComment } from "../lib/diffComments.ts";
import {
  DIFF_COPY,
  DIFF_MINUS_SIGN,
  formatFileStatusLabel,
  resolveDiffComparison,
  resolveDiffEmptyState,
  resolveDiffScopeStats,
  resolveFileLineStats,
} from "../lib/diffLabels.ts";
import { DIFF_LINE_WINDOW, indexFilePatches, readPatchRows, type PatchRow } from "../lib/taskDiff.ts";
import { cn } from "../lib/utils.ts";

function inferHighlightLangFromPath(filePath: string): string | undefined {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return undefined;
  return base.slice(dot + 1);
}

function MobilePatchPreview({
  filePath,
  body,
  wrap,
  canComment,
  fileComments,
  onAddComment,
  onRemoveComment,
}: {
  filePath: string;
  body: string;
  wrap: boolean;
  canComment: boolean;
  fileComments: readonly DiffLineComment[];
  onAddComment?: (item: Omit<DiffLineComment, "id">) => void;
  onRemoveComment?: (id: string) => void;
}) {
  const [expandedAll, setExpandedAll] = useState(false);
  const [highlighter, setHighlighter] = useState(() => getCachedHighlighter());
  const [commentingRowIdx, setCommentingRowIdx] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");

  useEffect(() => {
    if (highlighter) return;
    let active = true;
    void loadCodeHighlighter().then((fn) => {
      if (active) setHighlighter(() => fn);
    });
    return () => {
      active = false;
    };
  }, [highlighter]);

  const lang = useMemo(() => inferHighlightLangFromPath(filePath), [filePath]);
  const rows = useMemo(() => readPatchRows(body), [body]);
  const truncated = !expandedAll && rows.length > DIFF_LINE_WINDOW;
  const visibleRows = useMemo(
    () => (truncated ? rows.slice(0, DIFF_LINE_WINDOW) : rows),
    [rows, truncated],
  );

  const commentsByRowKey = useMemo(() => {
    const map = new Map<string, DiffLineComment[]>();
    for (const c of fileComments) {
      const key = `${c.kind}:${c.line ?? ""}:${c.oldLine ?? ""}`;
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [fileComments]);

  const handleRowTap = (index: number, row: PatchRow) => {
    if (!canComment || !onAddComment) return;
    if (row.kind !== "add" && row.kind !== "delete" && row.kind !== "context") return;
    if (commentingRowIdx === index) {
      setCommentingRowIdx(null);
      setCommentText("");
    } else {
      setCommentingRowIdx(index);
      setCommentText("");
    }
  };

  const handleSaveComment = (row: PatchRow) => {
    const trimmed = commentText.trim();
    if (!trimmed || !onAddComment) return;
    if (row.kind !== "add" && row.kind !== "delete" && row.kind !== "context") return;
    onAddComment({
      path: filePath,
      line: row.next ?? null,
      oldLine: row.old ?? null,
      kind: row.kind,
      code: row.text,
      comment: trimmed,
    });
    setCommentingRowIdx(null);
    setCommentText("");
  };

  return (
    <div className="bg-[var(--surface-sunken)]">
      <div
        data-vaul-no-drag=""
        tabIndex={0}
        data-testid="mobile-diff-patch"
        data-wrap={wrap}
        className="max-h-[54dvh] overflow-auto overscroll-contain py-1.5 font-mono text-xs leading-5"
      >
        <div className={wrap ? "w-full" : "min-w-full w-fit"}>
          {visibleRows.map((row, index) => {
            if (row.kind === "hunk" || row.kind === "note") {
              return (
                <div
                  key={index}
                  className={cn(
                    "bg-[var(--surface-sunken)] px-3 py-0.5 text-xs text-brand",
                    wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
                  )}
                >
                  {row.text}
                </div>
              );
            }

            const lineNumber = row.next ?? row.old ?? null;
            const prefix =
              row.kind === "add" ? "+" : row.kind === "delete" ? DIFF_MINUS_SIGN : " ";
            const highlighted =
              highlighter && lang && row.text.length > 0 && row.text.length <= 2000
                ? highlighter(row.text, lang)
                : null;
            const rowKey = `${row.kind}:${row.next ?? ""}:${row.old ?? ""}`;
            const rowComments = commentsByRowKey.get(rowKey) ?? [];
            const isCommenting = commentingRowIdx === index;

            return (
              <Fragment key={index}>
                <div
                  role={canComment ? "button" : undefined}
                  tabIndex={canComment ? 0 : undefined}
                  data-testid="mobile-diff-line"
                  data-line-kind={row.kind}
                  data-line-number={lineNumber ?? undefined}
                  onClick={() => handleRowTap(index, row)}
                  onKeyDown={(e) => {
                    if (canComment && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      handleRowTap(index, row);
                    }
                  }}
                  className={cn(
                    "grid grid-cols-[2.5rem_1rem_minmax(0,1fr)] items-start px-2 py-[1px] transition-colors",
                    canComment && "cursor-pointer active:bg-brand-soft/60",
                    isCommenting && "ring-1 ring-inset ring-brand/60",
                    row.kind === "add"
                      ? "bg-[var(--status-success-soft)]"
                      : row.kind === "delete"
                        ? "bg-[var(--status-danger-soft)]"
                        : "",
                  )}
                >
                  <span className="select-none pr-2 text-right text-xs text-muted-foreground tabular-nums">
                    {lineNumber ?? ""}
                  </span>
                  <span
                    className={cn(
                      "select-none text-center font-semibold",
                      row.kind === "add"
                        ? "text-[var(--status-success-text)]"
                        : row.kind === "delete"
                          ? "text-[var(--status-danger-text)]"
                          : "text-muted-foreground/60",
                    )}
                  >
                    {prefix}
                  </span>
                  {highlighted ? (
                    <span
                      className={cn(
                        "min-w-0 pr-3",
                        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
                      )}
                      dangerouslySetInnerHTML={{ __html: highlighted.html }}
                    />
                  ) : (
                    <span
                      className={cn(
                        "min-w-0 pr-3",
                        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
                        row.kind === "add"
                          ? "text-[var(--status-success-text)]"
                          : row.kind === "delete"
                            ? "text-[var(--status-danger-text)]"
                            : "text-foreground",
                      )}
                    >
                      {row.text}
                    </span>
                  )}
                </div>

                {/* Existing inline comments on this line */}
                {rowComments.map((c) => (
                  <div
                    key={c.id}
                    data-testid="mobile-diff-saved-comment"
                    className="sticky left-0 flex items-start justify-between gap-2 border-y border-brand/25 border-l-3 border-l-brand bg-[var(--surface-raised)] px-3 py-2 font-sans text-xs text-foreground whitespace-normal"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-brand tabular-nums">
                        批注 · 第 {c.line ?? c.oldLine ?? "?"} 行
                      </div>
                      <div className="mt-0.5 break-words">{c.comment}</div>
                    </div>
                    {onRemoveComment && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="删除批注"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveComment(c.id);
                        }}
                        className="shrink-0 text-muted-foreground"
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" />
                      </Button>
                    )}
                  </div>
                ))}

                {/* Tap-line inline comment bar */}
                {isCommenting && (
                  <div
                    data-testid="mobile-diff-inline-comment"
                    className="sticky left-0 flex flex-col gap-2 border-y border-brand/35 border-l-3 border-l-brand bg-[var(--surface-raised)] px-3 py-2.5 font-sans whitespace-normal"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-brand tabular-nums">
                        <MessageSquarePlus aria-hidden="true" className="size-3.5" />
                        <span>
                          批注 {filePath}:{lineNumber ?? "?"}
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="关闭行内批注"
                        onClick={() => {
                          setCommentingRowIdx(null);
                          setCommentText("");
                        }}
                        className="text-muted-foreground"
                      >
                        <X aria-hidden="true" className="size-3.5" />
                      </Button>
                    </div>
                    <input
                      type="text"
                      autoFocus
                      data-testid="mobile-diff-comment-input"
                      aria-label="输入代码批注"
                      placeholder="输入修改建议或审查意见…"
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && commentText.trim()) {
                          e.preventDefault();
                          handleSaveComment(row);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setCommentingRowIdx(null);
                          setCommentText("");
                        }
                      }}
                      className="h-10 w-full rounded-lg border border-border bg-[var(--surface-paper)] px-3 text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="min-h-9 px-3"
                        onClick={() => {
                          setCommentingRowIdx(null);
                          setCommentText("");
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={!commentText.trim()}
                        data-testid="mobile-diff-comment-save"
                        className="mobile-primary min-h-9 px-3.5"
                        onClick={() => handleSaveComment(row)}
                      >
                        保存批注
                      </Button>
                    </div>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      </div>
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
  canComment = true,
  diffComments = [],
  onAddDiffComment,
  onRemoveDiffComment,
  onClearDiffComments,
  onInsertDiffComments,
  onSendDiffCommentsFix,
  sendingFix = false,
  onOpenDelivery,
}: {
  diffQuery: WorkspaceDiffQueryState;
  delivery: WorkspaceDeliveryController;
  initialPath?: string | null;
  canComment?: boolean;
  diffComments?: readonly DiffLineComment[];
  onAddDiffComment?: (item: Omit<DiffLineComment, "id">) => void;
  onRemoveDiffComment?: (id: string) => void;
  onClearDiffComments?: () => void;
  onInsertDiffComments?: () => void;
  onSendDiffCommentsFix?: () => void;
  sendingFix?: boolean;
  onOpenDelivery?: (mode: "merge" | "pr" | "commit") => void;
}) {
  const { data, isLoading, isError, refetch } = diffQuery;
  const patches = useMemo(() => indexFilePatches(data?.observation), [data]);
  const [expanded, setExpanded] = useState<string | null>(initialPath ?? null);
  const [wrap, setWrap] = useState(false);
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (initialPath) {
      setExpanded(initialPath);
    }
  }, [initialPath]);

  if (isError && !data) {
    return (
      <div role="alert" className="flex flex-col items-center gap-3 p-6 text-center">
        <p className="text-sm text-muted-foreground">无法读取代码变更。</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={refetch}>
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
  const deliveryLabel =
    defaultDeliveryMode === "merge"
      ? "合入主干"
      : defaultDeliveryMode === "pr"
        ? delivery.view.isPrUpdate
          ? "更新 PR"
          : "创建 PR"
        : "提交分支";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        data-vaul-no-drag=""
        data-testid="mobile-diff-comparison"
        title={comparison.directionLabel}
        aria-label={comparison.ariaLabel}
        className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-[var(--surface-sunken)] px-4 py-1.5 text-xs"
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
        data-vaul-no-drag=""
        data-testid="mobile-diff-summary"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface-paper)] px-4 py-2 text-sm font-medium tabular-nums"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span data-testid="mobile-diff-file-count">{scopeStats.fileCountLabel}</span>
          {scopeStats.hasChanges && (
            <span
              data-testid="mobile-diff-stats"
              aria-label={scopeStats.ariaSummary}
              className="inline-flex items-center gap-2 font-mono text-xs"
            >
              {scopeStats.additions > 0 && (
                <span className="text-success-foreground">{scopeStats.additionsLabel}</span>
              )}
              {scopeStats.deletions > 0 && (
                <span className="text-destructive-foreground">{scopeStats.deletionsLabel}</span>
              )}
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
        </div>
      </div>

      {observation.files.length > 5 && (
        <div data-vaul-no-drag="" className="shrink-0 border-b border-border px-4 py-2">
          <label className="flex items-center gap-2 rounded-lg border border-border bg-[var(--surface-sunken)] px-3 text-xs">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <input
              type="search"
              aria-label="搜索变更文件"
              placeholder="搜索文件…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-11 min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-muted-foreground"
            />
            {search && (
              <button
                type="button"
                aria-label="清空文件搜索"
                onClick={() => setSearch("")}
                className="-mr-2 grid size-11 shrink-0 place-items-center text-muted-foreground hover:text-foreground"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            )}
          </label>
        </div>
      )}

      <div
        data-vaul-no-drag=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4"
        data-testid="mobile-diff-files"
      >
        {observation.diffTruncated && (
          <p className="px-4 pt-2 text-xs text-warning-foreground">{DIFF_COPY.remoteTruncatedNotice}</p>
        )}

        {!observation.files.length && (
          <div
            role="status"
            data-testid={
              emptyState.kind === "unavailable" ? "mobile-diff-unavailable" : "mobile-diff-empty"
            }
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
          const fileComments = diffComments.filter((c) => c.path === file.path);
          const open = expanded === file.path;
          const statusTone =
            file.status === "A" || file.status === "??"
              ? "text-success-foreground"
              : file.status === "D"
                ? "text-destructive-foreground"
                : "text-muted-foreground";
          return (
            <div key={file.path} className="border-t border-border first:border-t-0">
              <button
                type="button"
                data-testid={`mobile-diff-file-toggle-${file.path}`}
                onClick={() => setExpanded(open ? null : file.path)}
                aria-expanded={open}
                className="flex min-h-12 w-full min-w-0 items-center gap-2 px-4 py-3 text-left font-mono text-sm"
              >
                <ChevronDown
                  aria-hidden="true"
                  className={`size-4 shrink-0 transition-transform ${open ? "" : "-rotate-90"}`}
                />
                <span
                  title={formatFileStatusLabel(file.status)}
                  className={`shrink-0 rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 text-xs font-semibold ${statusTone}`}
                >
                  {file.status}
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
                {fileComments.length > 0 && (
                  <span className="shrink-0 rounded-full bg-brand-soft px-1.5 py-0.5 font-sans text-xs font-semibold text-brand tabular-nums">
                    {fileComments.length} 批注
                  </span>
                )}
                {lineStats?.hasStats && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums">
                    {lineStats.additions > 0 && (
                      <span className="text-success-foreground">+{lineStats.additions}</span>
                    )}
                    {lineStats.deletions > 0 && (
                      <span className="text-destructive-foreground">
                        {DIFF_MINUS_SIGN}
                        {lineStats.deletions}
                      </span>
                    )}
                  </span>
                )}
              </button>
              {open &&
                (patch?.kind === "text" && patch.body ? (
                  <MobilePatchPreview
                    key={file.path}
                    filePath={file.path}
                    body={patch.body}
                    wrap={wrap}
                    canComment={canComment}
                    fileComments={fileComments}
                    onAddComment={onAddDiffComment}
                    onRemoveComment={onRemoveDiffComment}
                  />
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

      {/* Sticky Bottom Bar: Diff Comments Batch + Delivery CTA (SnapSheet handles safe-area-inset-bottom) */}
      {(diffComments.length > 0 || (canDeliver && onOpenDelivery)) && (
        <div
          data-vaul-no-drag=""
          data-testid="mobile-diff-sticky-footer"
          className="flex shrink-0 flex-col gap-2 border-t border-border bg-[var(--surface-floating)] px-4 py-2.5"
        >
          {diffComments.length > 0 && (
            <div
              data-testid="mobile-diff-comments-bar"
              className="flex items-center justify-between gap-2 rounded-xl border border-brand/30 bg-brand-soft px-3 py-2 text-xs"
            >
              <span className="font-medium text-brand tabular-nums">
                {diffComments.length} 条行内批注
              </span>
              <div className="flex items-center gap-1.5">
                {onClearDiffComments && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="min-h-9 px-2.5"
                    onClick={onClearDiffComments}
                  >
                    清空
                  </Button>
                )}
                {onInsertDiffComments && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="mobile-diff-insert-comments-btn"
                    className="min-h-9 bg-[var(--surface-paper)] px-2.5"
                    onClick={onInsertDiffComments}
                  >
                    填入输入框
                  </Button>
                )}
                {onSendDiffCommentsFix && (
                  <Button
                    type="button"
                    size="xs"
                    loading={sendingFix}
                    disabled={sendingFix}
                    data-testid="mobile-diff-send-comments-btn"
                    className="mobile-primary min-h-9 gap-1 px-3"
                    onClick={onSendDiffCommentsFix}
                  >
                    <Send aria-hidden="true" className="size-3" />
                    <span>发送修复</span>
                  </Button>
                )}
              </div>
            </div>
          )}

          {canDeliver && onOpenDelivery && (
            <Button
              type="button"
              data-testid="mobile-diff-deliver-cta"
              className="mobile-primary h-11 w-full gap-1.5 rounded-xl text-sm font-semibold"
              onClick={() => onOpenDelivery(defaultDeliveryMode)}
            >
              <GitMerge className="size-4" aria-hidden="true" />
              <span>{deliveryLabel}</span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
