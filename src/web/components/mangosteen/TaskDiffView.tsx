import {
  ArrowRight,
  AtSign,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Columns2,
  Download,
  FileDiff,
  MessageSquarePlus,
  RefreshCw,
  Rows3,
  Search,
  Send,
  Trash2,
  WrapText,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChangedFile, GitObservation, TaskDiffStats } from "../../../core/types.ts";
import { taskDiffImageUrl } from "../../api.ts";
import {
  canOpenPathLocally,
  getDesktopInfo,
  isDesktopApp,
  joinDesktopPath,
  listDesktopEditors,
  openInDesktopEditor,
} from "../../lib/desktopBridge.ts";
import type { DiffLineComment } from "../../lib/diffComments.ts";
import {
  DIFF_COPY,
  DIFF_MINUS_SIGN,
  formatFileStatusLabel,
  resolveDiffComparison,
  resolveDiffEmptyState,
  resolveDiffScopeStats,
  resolveFileLineStats,
  type DiffComparisonInput,
} from "../../lib/diffLabels.ts";
import type { DiffCodeToken, DiffThemeMode, SplitDiffRow } from "../../lib/shikiDiffHighlighter.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import {
  DIFF_LINE_WINDOW,
  findPatchTargetRows,
  indexFilePatches,
  readPatchRows,
  type FilePatch,
  type PatchRow,
} from "../../lib/taskDiff.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group.tsx";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { Toggle } from "../ui/toggle.tsx";
import { ImageLightbox, type LightboxImageItem } from "./AttachmentPreview.tsx";
import type { DiffFileTarget } from "./MangosteenWorkspace.tsx";

const DIFF_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const SPLIT_VIEW_MIN_WIDTH = 680;
const LAZY_HIGHLIGHT_THRESHOLD = 400;
const LAZY_HIGHLIGHT_BATCH = 200;

type ShikiDiffModule = typeof import("../../lib/shikiDiffHighlighter.ts");
let shikiDiffModulePromise: Promise<ShikiDiffModule> | null = null;
function loadShikiDiffModule(): Promise<ShikiDiffModule> {
  if (!shikiDiffModulePromise) {
    shikiDiffModulePromise = import("../../lib/shikiDiffHighlighter.ts");
  }
  return shikiDiffModulePromise;
}

function buildSplitRows(rows: readonly PatchRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === "hunk" || row.kind === "note") {
      out.push({ kind: "marker", rowIndex: i, row });
      i += 1;
      continue;
    }
    if (row.kind === "context") {
      const cell = { rowIndex: i, row };
      out.push({ kind: "pair", left: cell, right: cell });
      i += 1;
      continue;
    }
    const deletes: Array<{ rowIndex: number; row: PatchRow }> = [];
    const adds: Array<{ rowIndex: number; row: PatchRow }> = [];
    while (i < rows.length && rows[i]!.kind === "delete") {
      deletes.push({ rowIndex: i, row: rows[i]! });
      i += 1;
    }
    while (i < rows.length && rows[i]!.kind === "add") {
      adds.push({ rowIndex: i, row: rows[i]! });
      i += 1;
    }
    const count = Math.max(deletes.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      out.push({ kind: "pair", left: deletes[k] ?? null, right: adds[k] ?? null });
    }
  }
  return out;
}

function CodeTokens({ text, tokens }: { text: string; tokens?: DiffCodeToken[] }) {
  if (!tokens || tokens.length === 0) return <>{text}</>;
  return (
    <>
      {tokens.map((tok, i) => (
        <span
          key={i}
          className="shiki-token"
          data-shiki-token="true"
          style={
            tok.color || tok.fontStyle
              ? {
                  ...(tok.color ? { color: tok.color } : {}),
                  ...(tok.fontStyle && (tok.fontStyle & 1) ? { fontStyle: "italic" } : {}),
                  ...(tok.fontStyle && (tok.fontStyle & 2) ? { fontWeight: 600 } : {}),
                }
              : undefined
          }
        >
          {tok.content}
        </span>
      ))}
    </>
  );
}

function DiffBinaryImagePreview({
  projectId,
  taskId,
  filePath,
  version,
  fallbackLabel = "二进制文件",
}: {
  projectId: string | null | undefined;
  taskId: string;
  filePath: string;
  version?: string | null;
  fallbackLabel?: string;
}) {
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [filePath, version]);

  if (failed) {
    return <div className="task-diff-status">{fallbackLabel}</div>;
  }

  const name = filePath.split("/").pop() ?? filePath;
  const src = taskDiffImageUrl(taskId, filePath, { v: version ?? undefined }, projectId);
  const downloadHref = taskDiffImageUrl(taskId, filePath, { download: true }, projectId);
  const lightboxItems: LightboxImageItem[] = [{ id: filePath, name, src, downloadHref }];

  return (
    <div className="flex flex-col items-center gap-3 p-4" data-testid="task-diff-image-preview">
      <button
        type="button"
        aria-label={`放大预览 ${name}`}
        title="点击放大预览"
        onClick={() => setLightboxOpen(true)}
        className="flex min-h-20 min-w-36 cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-border bg-[var(--surface-sunken)] p-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <img
          src={src}
          alt={name}
          onError={() => setFailed(true)}
          className="max-h-96 max-w-full rounded object-contain"
        />
      </button>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-mono">{filePath}</span>
        <Button
          size="xs"
          variant="outline"
          render={<a href={downloadHref} download={name} />}
        >
          <Download aria-hidden="true" className="size-3" />
          <span>下载</span>
        </Button>
      </div>
      <ImageLightbox
        images={lightboxItems}
        activeId={lightboxOpen ? filePath : null}
        onActiveIdChange={(id) => setLightboxOpen(Boolean(id))}
      />
    </div>
  );
}

const emptyFiles: ChangedFile[] = [];

function FileName({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  return (
    <span className="task-diff-file-name" title={path}>
      <span>{path.slice(slash + 1)}</span>
      {slash >= 0 && <small>{path.slice(0, slash)}</small>}
    </span>
  );
}

function FileList({ files, patches, selected, onSelect, searchRef, scrollable = false }: {
  files: ChangedFile[];
  patches: Map<string, FilePatch>;
  selected: string | undefined;
  onSelect: (path: string) => void;
  searchRef?: React.RefObject<HTMLInputElement | null>;
  scrollable?: boolean;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const shown = query ? files.filter((file) => file.path.toLowerCase().includes(query)) : files;

  const listMarkup = (
    <ul
      className={cn(
        "task-diff-file-list",
        scrollable && "min-h-0 flex-1 overflow-y-auto overscroll-contain",
      )}
    >
      {shown.map((file) => {
        const filePatch = patches.get(file.path);
        const lineStats = resolveFileLineStats(file, filePatch);
        const hasLineStats = Boolean(lineStats?.hasStats);
        return (
          <li key={file.path}>
            <button type="button" aria-current={file.path === selected ? "true" : undefined}
              aria-label={file.path} className="task-diff-file" onClick={() => onSelect(file.path)}
            >
              <span
                className="task-diff-file-status"
                aria-hidden="true"
                data-status={file.status}
                title={formatFileStatusLabel(file.status)}
              >
                {file.status}
              </span>
              <FileName path={file.path} />
              {hasLineStats && lineStats && (
                <span className="task-diff-file-stats" aria-hidden="true">
                  {lineStats.additions > 0 && <span className="task-diff-stat-add">+{lineStats.additions}</span>}
                  {lineStats.deletions > 0 && <span className="task-diff-stat-del">{DIFF_MINUS_SIGN}{lineStats.deletions}</span>}
                </span>
              )}
            </button>
          </li>
        );
      })}
      {shown.length === 0 && <li className="px-2 py-3 text-center text-xs text-muted-foreground">无匹配文件</li>}
    </ul>
  );

  return (
    <>
      <div className="p-2">
        <InputGroup>
          <InputGroupInput
            ref={searchRef}
            type="search"
            size="sm"
            aria-label="搜索变更文件"
            placeholder="搜索文件…"
            value={search}
            className="text-xs"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && shown.length === 1) onSelect(shown[0]!.path);
            }}
          />
          <InputGroupAddon align="inline-start">
            <Search aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          {search && (
            <InputGroupAddon align="inline-end">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空文件搜索"
                className="size-5"
                onClick={() => setSearch("")}
              >
                <X aria-hidden="true" className="size-3" />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>
      {listMarkup}
    </>
  );
}

function PatchLines({
  filePath,
  body,
  theme,
  viewMode,
  lineTarget,
  canComment,
  fileComments,
  onAddComment,
  onRemoveComment,
}: {
  filePath: string;
  body: string;
  theme: DiffThemeMode;
  viewMode: "unified" | "split";
  lineTarget?: { id: number; line?: number; endLine?: number } | null;
  canComment?: boolean;
  fileComments: DiffLineComment[];
  onAddComment?: (item: Omit<DiffLineComment, "id">) => void;
  onRemoveComment?: (id: string) => void;
}) {
  const [expandedAll, setExpandedAll] = useState(false);
  const [editingRowIndex, setEditingRowIndex] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");
  const [tokensByRow, setTokensByRow] = useState<Map<number, DiffCodeToken[]>>(() => new Map());
  const linesRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => readPatchRows(body), [body]);
  const { anchorIndex, targetedIndices } = useMemo(
    () => findPatchTargetRows(rows, lineTarget?.line, lineTarget?.endLine),
    [rows, lineTarget?.line, lineTarget?.endLine],
  );
  const needsExpandForTarget = anchorIndex >= DIFF_LINE_WINDOW;
  const truncated = !expandedAll && !needsExpandForTarget && rows.length > DIFF_LINE_WINDOW;
  const visibleRows = useMemo(
    () => (truncated ? rows.slice(0, DIFF_LINE_WINDOW) : rows),
    [rows, truncated],
  );
  const splitRows = useMemo(
    () => (viewMode === "split" ? buildSplitRows(visibleRows) : []),
    [viewMode, visibleRows],
  );

  // Zero-WASM Shiki syntax highlighting with windowed chunking for >400-line files so scrolling stays 60fps.
  useEffect(() => {
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const total = visibleRows.length;
    if (total === 0) {
      setTokensByRow(new Map());
      return;
    }

    const run = async () => {
      const mod = await loadShikiDiffModule();
      if (cancelled) return;
      if (total <= LAZY_HIGHLIGHT_THRESHOLD) {
        const map = await mod.highlightPatchRowSlice(visibleRows, filePath, theme, { start: 0, end: total });
        if (!cancelled) setTokensByRow(map);
        return;
      }

      // Highlight the focused window first (centered on anchorIndex if jumping, else top 400 lines).
      const focusStart =
        anchorIndex >= 0
          ? Math.max(0, Math.min(total - LAZY_HIGHLIGHT_THRESHOLD, anchorIndex - Math.floor(LAZY_HIGHLIGHT_THRESHOLD / 2)))
          : 0;
      const focusEnd = Math.min(total, focusStart + LAZY_HIGHLIGHT_THRESHOLD);
      const initialMap = await mod.highlightPatchRowSlice(visibleRows, filePath, theme, {
        start: focusStart,
        end: focusEnd,
      });
      if (cancelled) return;
      setTokensByRow(initialMap);

      // Schedule remaining chunks lazily in 200-line slices to avoid blocking main-thread scroll frames.
      const pendingRanges: Array<{ start: number; end: number }> = [];
      for (let s = 0; s < focusStart; s += LAZY_HIGHLIGHT_BATCH) {
        pendingRanges.push({ start: s, end: Math.min(focusStart, s + LAZY_HIGHLIGHT_BATCH) });
      }
      for (let s = focusEnd; s < total; s += LAZY_HIGHLIGHT_BATCH) {
        pendingRanges.push({ start: s, end: Math.min(total, s + LAZY_HIGHLIGHT_BATCH) });
      }

      let cursor = 0;
      const processNext = () => {
        if (cancelled || cursor >= pendingRanges.length) return;
        const nextRange = pendingRanges[cursor++]!;
        void mod.highlightPatchRowSlice(visibleRows, filePath, theme, nextRange).then((chunk) => {
          if (cancelled) return;
          if (chunk.size > 0) {
            setTokensByRow((prev) => {
              const merged = new Map(prev);
              for (const [k, v] of chunk) merged.set(k, v);
              return merged;
            });
          }
          if (cursor < pendingRanges.length) {
            timers.push(setTimeout(processNext, 16));
          }
        });
      };

      if (pendingRanges.length > 0) {
        timers.push(setTimeout(processNext, 16));
      }
    };

    void run();
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [filePath, theme, visibleRows, anchorIndex]);

  useEffect(() => {
    if (!lineTarget || anchorIndex < 0) return;
    const anchor = linesRef.current?.querySelector<HTMLElement>('[data-target-anchor="true"]');
    if (!anchor) return;
    const reduced =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    anchor.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  }, [lineTarget?.id, anchorIndex, viewMode]);

  const submitRowComment = (row: { kind: "add" | "delete" | "context"; text: string; old?: number; next?: number }) => {
    const clean = commentText.trim();
    if (!clean || !onAddComment) return;
    onAddComment({
      path: filePath,
      line: row.next ?? null,
      oldLine: row.old ?? null,
      kind: row.kind,
      code: row.text,
      comment: clean,
    });
    setCommentText("");
    setEditingRowIndex(null);
  };

  const renderCommentCardsAndEditor = (
    rowIndex: number,
    row: PatchRow,
    rowComments: DiffLineComment[],
  ) => {
    if (row.kind === "hunk" || row.kind === "note") return null;
    const rowKind: "add" | "delete" | "context" = row.kind;
    const isEditing = editingRowIndex === rowIndex;
    return (
      <>
        {rowComments.map((item) => (
          <div key={item.id} className="task-diff-line-comment-box" data-testid="task-diff-line-comment-card">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 whitespace-pre-wrap text-foreground">{item.comment}</div>
              {onRemoveComment && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="删除批注"
                  title="删除批注"
                  onClick={() => onRemoveComment(item.id)}
                >
                  <X aria-hidden="true" className="size-3" />
                </Button>
              )}
            </div>
          </div>
        ))}
        {isEditing && (
          <div className="task-diff-line-comment-box flex flex-col gap-2" data-testid="task-diff-line-comment-editor">
            <Textarea
              autoFocus
              aria-label={`第 ${row.next ?? row.old ?? rowIndex + 1} 行审查批注`}
              rows={2}
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditingRowIndex(null);
                  setCommentText("");
                } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submitRowComment({ kind: rowKind, text: row.text, old: row.old, next: row.next });
                }
              }}
              placeholder="输入批注…"
              className="text-xs"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setEditingRowIndex(null);
                  setCommentText("");
                }}
              >
                取消
              </Button>
              <Button
                type="button"
                size="xs"
                data-testid="task-diff-line-comment-save"
                disabled={!commentText.trim()}
                onClick={() => submitRowComment({ kind: rowKind, text: row.text, old: row.old, next: row.next })}
              >
                添加批注
              </Button>
            </div>
          </div>
        )}
      </>
    );
  };

  if (viewMode === "split") {
    return (
      <div ref={linesRef} className="task-diff-split-lines" data-testid="task-diff-split-lines">
        {splitRows.map((entry, idx) => {
          if (entry.kind === "marker") {
            return (
              <div key={`m-${entry.rowIndex}`} className="task-diff-marker" data-kind={entry.row.kind}>
                {entry.row.text}
              </div>
            );
          }

          const { left, right } = entry;
          const isSameContext = Boolean(left && right && left.rowIndex === right.rowIndex);
          const leftComments = left
            ? fileComments.filter(
                (c) => (c.line ?? null) === (left.row.next ?? null) && (c.oldLine ?? null) === (left.row.old ?? null),
              )
            : [];
          const rightComments =
            right && !isSameContext
              ? fileComments.filter(
                  (c) => (c.line ?? null) === (right.row.next ?? null) && (c.oldLine ?? null) === (right.row.old ?? null),
                )
              : [];

          return (
            <Fragment key={`s-${idx}`}>
              <div className="task-diff-split-row">
                {left ? (
                  <div
                    className="task-diff-split-cell"
                    data-kind={left.row.kind}
                    data-commentable={canComment ? "true" : undefined}
                    data-targeted={targetedIndices.has(left.rowIndex) ? "true" : undefined}
                    data-target-anchor={left.rowIndex === anchorIndex ? "true" : undefined}
                  >
                    <span className="task-diff-gutter">
                      {canComment && (
                        <button
                          type="button"
                          data-testid="task-diff-line-comment-btn"
                          className="task-diff-comment-trigger touch-visible"
                          title="添加批注"
                          aria-label={`给第 ${left.row.old ?? left.row.next ?? left.rowIndex + 1} 行添加批注`}
                          onClick={() => {
                            setEditingRowIndex(editingRowIndex === left.rowIndex ? null : left.rowIndex);
                            setCommentText("");
                          }}
                        >
                          <MessageSquarePlus aria-hidden="true" className="size-3" />
                        </button>
                      )}
                      {left.row.old}
                    </span>
                    <span className="task-diff-sign">{left.row.kind === "delete" ? "−" : ""}</span>
                    <code>
                      <CodeTokens text={left.row.text} tokens={tokensByRow.get(left.rowIndex)} />
                    </code>
                  </div>
                ) : (
                  <div className="task-diff-split-cell" data-kind="empty" aria-hidden="true">
                    <span className="task-diff-gutter" />
                    <span className="task-diff-sign" />
                    <code />
                  </div>
                )}

                {right ? (
                  <div
                    className="task-diff-split-cell"
                    data-kind={right.row.kind}
                    data-commentable={canComment ? "true" : undefined}
                    data-targeted={targetedIndices.has(right.rowIndex) ? "true" : undefined}
                    data-target-anchor={!isSameContext && right.rowIndex === anchorIndex ? "true" : undefined}
                  >
                    <span className="task-diff-gutter">
                      {canComment && !isSameContext && (
                        <button
                          type="button"
                          data-testid="task-diff-line-comment-btn"
                          className="task-diff-comment-trigger touch-visible"
                          title="添加批注"
                          aria-label={`给第 ${right.row.next ?? right.row.old ?? right.rowIndex + 1} 行添加批注`}
                          onClick={() => {
                            setEditingRowIndex(editingRowIndex === right.rowIndex ? null : right.rowIndex);
                            setCommentText("");
                          }}
                        >
                          <MessageSquarePlus aria-hidden="true" className="size-3" />
                        </button>
                      )}
                      {right.row.next}
                    </span>
                    <span className="task-diff-sign">{right.row.kind === "add" ? "+" : ""}</span>
                    <code>
                      <CodeTokens text={right.row.text} tokens={tokensByRow.get(right.rowIndex)} />
                    </code>
                  </div>
                ) : (
                  <div className="task-diff-split-cell" data-kind="empty" aria-hidden="true">
                    <span className="task-diff-gutter" />
                    <span className="task-diff-sign" />
                    <code />
                  </div>
                )}
              </div>
              {left && renderCommentCardsAndEditor(left.rowIndex, left.row, leftComments)}
              {right && !isSameContext && renderCommentCardsAndEditor(right.rowIndex, right.row, rightComments)}
            </Fragment>
          );
        })}
        {truncated && (
          <div className="flex items-center justify-center border-t border-border py-3">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="task-diff-expand-lines"
              onClick={() => setExpandedAll(true)}
            >
              展开剩余 +{rows.length - DIFF_LINE_WINDOW} 行
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={linesRef} className="task-diff-lines">
      {visibleRows.map((row, index) => {
        const { kind, text, old, next } = row;
        if (kind === "hunk" || kind === "note") {
          return <div key={index} className="task-diff-marker" data-kind={kind}>{text}</div>;
        }
        const rowComments = fileComments.filter(
          (c) => (c.line ?? null) === (next ?? null) && (c.oldLine ?? null) === (old ?? null),
        );
        const isEditing = editingRowIndex === index;
        return (
          <Fragment key={index}>
            <div
              className="task-diff-line"
              data-kind={kind}
              data-commentable={canComment ? "true" : undefined}
              data-targeted={targetedIndices.has(index) ? "true" : undefined}
              data-target-anchor={index === anchorIndex ? "true" : undefined}
            >
              <span className="task-diff-gutter">
                {canComment && (
                  <button
                    type="button"
                    data-testid="task-diff-line-comment-btn"
                    className="task-diff-comment-trigger touch-visible"
                    title="添加批注"
                    aria-label={`给第 ${next ?? old ?? index + 1} 行添加批注`}
                    onClick={() => {
                      setEditingRowIndex(isEditing ? null : index);
                      setCommentText("");
                    }}
                  >
                    <MessageSquarePlus aria-hidden="true" className="size-3" />
                  </button>
                )}
                {old}
              </span>
              <span className="task-diff-gutter">{next}</span>
              <span className="task-diff-sign">{kind === "add" ? "+" : kind === "delete" ? "−" : ""}</span>
              <code>
                <CodeTokens text={text} tokens={tokensByRow.get(index)} />
              </code>
            </div>
            {renderCommentCardsAndEditor(index, row, rowComments)}
          </Fragment>
        );
      })}
      {truncated && (
        <div className="flex items-center justify-center border-t border-border py-3">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="task-diff-expand-lines"
            onClick={() => setExpandedAll(true)}
          >
            展开剩余 +{rows.length - DIFF_LINE_WINDOW} 行
          </Button>
        </div>
      )}
    </div>
  );
}

export function TaskDiffView({
  projectId,
  taskId,
  worktreePath = null,
  nodeId = null,
  comparison: comparisonInput,
  observation,
  stats,
  request,
  panelOpen,
  targetFile,
  onTargetConsumed,
  onMention,
  diffComments = [],
  canComment = false,
  sendingFix = false,
  onAddDiffComment,
  onRemoveDiffComment,
  onClearDiffComments,
  onInsertDiffComments,
  onSendDiffCommentsFix,
  delivery,
  signals,
}: {
  projectId?: string | null;
  taskId?: string | null;
  worktreePath?: string | null;
  nodeId?: string | null;
  comparison?: DiffComparisonInput | null;
  observation: GitObservation | undefined;
  stats: TaskDiffStats;
  request: { loading: boolean; fetching: boolean; failed: boolean; refresh: () => void };
  panelOpen: boolean;
  targetFile?: DiffFileTarget | null;
  onTargetConsumed?: (id: number) => void;
  onMention: (path: string) => void;
  diffComments?: DiffLineComment[];
  canComment?: boolean;
  sendingFix?: boolean;
  onAddDiffComment?: (item: Omit<DiffLineComment, "id">) => void;
  onRemoveDiffComment?: (id: string) => void;
  onClearDiffComments?: () => void;
  onInsertDiffComments?: () => void;
  onSendDiffCommentsFix?: () => void;
  delivery?: ReactNode;
  signals?: ReactNode;
}) {
  const files = observation?.files ?? emptyFiles;
  const [selected, setSelected] = useState<string | null>(() => targetFile?.path ?? null);
  const [appliedTargetId, setAppliedTargetId] = useState<number | null>(null);
  const [activeLineTarget, setActiveLineTarget] = useState<DiffFileTarget | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [detailWidth, setDetailWidth] = useState(0);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [canOpenInLocalEditor, setCanOpenInLocalEditor] = useState(false);
  const resolvedTheme = useUiStore((s) => s.resolvedTheme);
  const showToast = useUiStore((s) => s.showToast);

  useEffect(() => {
    if (!isDesktopApp() || !worktreePath) {
      setCanOpenInLocalEditor(false);
      return;
    }
    let cancelled = false;
    void Promise.all([getDesktopInfo(), listDesktopEditors()]).then(([info, env]) => {
      if (cancelled) return;
      setCanOpenInLocalEditor(
        canOpenPathLocally({
          hubUrl: info?.activeHubUrl,
          platform: info?.platform,
          nodeId,
          path: worktreePath,
          nodeWslMap: env?.nodeWslMap,
          profileKind: info?.activeProfileKind,
          usesSshTunnel: info?.activeProfileUsesSshTunnel,
          isLocalHub: info?.activeProfileIsLocal,
        }),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [worktreePath, nodeId]);
  const layoutRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const node = detailRef.current;
    if (!node) return;
    const sync = () => setDetailWidth(node.getBoundingClientRect().width);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const canSplit = detailWidth >= SPLIT_VIEW_MIN_WIDTH;
  const effectiveViewMode: "unified" | "split" = viewMode === "split" && canSplit ? "split" : "unified";
  const patches = useMemo(() => indexFilePatches(observation), [observation]);
  const comparison = useMemo(
    () =>
      resolveDiffComparison({
        ...comparisonInput,
        baseHead: comparisonInput?.baseHead ?? observation?.baselineHead ?? null,
        filesScope: comparisonInput?.filesScope ?? observation?.filesScope ?? null,
        baselineAvailable: comparisonInput?.baselineAvailable ?? observation?.baselineAvailable ?? true,
      }),
    [comparisonInput, observation?.baselineHead, observation?.filesScope, observation?.baselineAvailable],
  );
  const scopeStats = useMemo(
    () =>
      resolveDiffScopeStats({
        stats,
        displayedFilesCount: observation ? files.length : null,
        diffTruncated: observation?.diffTruncated,
      }),
    [stats, observation, files.length],
  );

  const matchedPendingTarget =
    targetFile && targetFile.id !== appliedTargetId && files.some((f) => f.path === targetFile.path)
      ? targetFile
      : null;

  if (matchedPendingTarget) {
    setAppliedTargetId(matchedPendingTarget.id);
    setActiveLineTarget(matchedPendingTarget);
    if (selected !== matchedPendingTarget.path) setSelected(matchedPendingTarget.path);
    if (pickerOpen) setPickerOpen(false);
  }

  const effectiveSelected = matchedPendingTarget ? matchedPendingTarget.path : selected;
  let selectedIndex = files.findIndex((file) => file.path === effectiveSelected);
  if (selectedIndex < 0 && files.length) {
    selectedIndex = Math.max(0, files.findIndex((file) => patches.get(file.path)?.kind === "text"));
  }
  const file = files[selectedIndex];
  if (observation && !matchedPendingTarget && selected !== (file?.path ?? null)) {
    setSelected(file?.path ?? null);
  }
  if (!panelOpen && pickerOpen) setPickerOpen(false);
  const patch = file ? patches.get(file.path) : undefined;
  const selectedFileStats = file ? resolveFileLineStats(file, patch) : null;
  const currentLineTarget =
    activeLineTarget && file && activeLineTarget.path === file.path ? activeLineTarget : null;

  const selectFileManually = (nextPath: string) => {
    setSelected(nextPath);
    setActiveLineTarget(null);
  };

  useEffect(() => {
    if (appliedTargetId === null) return;
    if (targetFile && targetFile.id === appliedTargetId) {
      onTargetConsumed?.(appliedTargetId);
    }
    const activeItem = navRef.current?.querySelector<HTMLElement>('button[aria-current="true"]');
    activeItem?.scrollIntoView({ block: "nearest" });
  }, [appliedTargetId, targetFile, onTargetConsumed]);

  useEffect(() => {
    if (!pickerOpen || !layoutRef.current) return;
    const resize = new ResizeObserver(() => {
      if (!triggerRef.current?.getClientRects().length) setPickerOpen(false);
    });
    resize.observe(layoutRef.current);
    return () => resize.disconnect();
  }, [pickerOpen]);

  const isFileCollapsed = Boolean(file && collapsedFiles[file.path]);
  const toggleFileCollapsed = (filePath: string) => {
    setCollapsedFiles((prev) => ({ ...prev, [filePath]: !prev[filePath] }));
  };

  let content: ReactNode;
  let isStatusBlock = false;
  let isErrorBlock = false;
  if (request.loading) {
    isStatusBlock = true;
    content = (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-4" />
        <span>加载 Diff…</span>
      </div>
    );
  } else if (request.failed && !observation) {
    isStatusBlock = true;
    isErrorBlock = true;
    content = (
      <Empty className="gap-3 py-8 px-4">
        <EmptyHeader className="gap-1">
          <EmptyTitle className="text-xs font-medium">{DIFF_COPY.unavailableTitle}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button size="xs" variant="outline" onClick={request.refresh}>
            <RefreshCw aria-hidden="true" className="size-3" />
            <span>重试</span>
          </Button>
        </EmptyContent>
      </Empty>
    );
  } else if (observation?.diffStatus === "unavailable") {
    isStatusBlock = true;
    const emptyState = resolveDiffEmptyState({
      diffStatus: observation.diffStatus,
      diffReason: observation.diffReason,
      comparison,
    });
    content = (
      <Empty className="gap-2 py-8 px-4" data-testid="task-diff-unavailable">
        <EmptyHeader className="gap-1">
          <FileDiff aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
          <EmptyTitle className="text-xs font-medium">{emptyState.title}</EmptyTitle>
          <EmptyDescription className="text-xs">{emptyState.description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else if (file && isFileCollapsed) {
    content = (
      <div className="task-diff-collapsed-notice" data-testid="task-diff-file-collapsed-notice">
        <span>已折叠 {file.path}</span>
        {selectedFileStats?.hasStats && (
          <span className="task-diff-file-head-stats">
            {selectedFileStats.additions > 0 && <span className="task-diff-stat-add">+{selectedFileStats.additions}</span>}
            {selectedFileStats.deletions > 0 && (
              <span className="task-diff-stat-del">{DIFF_MINUS_SIGN}{selectedFileStats.deletions}</span>
            )}
          </span>
        )}
        <Button type="button" size="xs" variant="outline" onClick={() => toggleFileCollapsed(file.path)}>
          展开差异
        </Button>
      </div>
    );
  } else if (patch?.kind === "binary" || patch?.kind === "omitted") {
    const fallbackLabel =
      patch.kind === "omitted" ? DIFF_COPY.omittedFile : DIFF_COPY.binaryFile;
    if (file && taskId && file.status !== "D" && DIFF_IMAGE_EXT_RE.test(file.path)) {
      content = (
        <DiffBinaryImagePreview
          projectId={projectId}
          taskId={taskId}
          filePath={file.path}
          version={observation?.fingerprint}
          fallbackLabel={fallbackLabel}
        />
      );
    } else {
      isStatusBlock = true;
      content = fallbackLabel;
    }
  } else if (patch?.kind === "text" && file) {
    const fileComments = diffComments.filter((c) => c.path === file.path);
    content = (
      <PatchLines
        filePath={file.path}
        body={patch.body}
        theme={resolvedTheme}
        viewMode={effectiveViewMode}
        lineTarget={currentLineTarget}
        canComment={canComment}
        fileComments={fileComments}
        onAddComment={onAddDiffComment}
        onRemoveComment={onRemoveDiffComment}
      />
    );
  } else if (patch?.kind === "metadata") {
    content = <pre className="task-diff-metadata">{patch.metadata.trimEnd()}</pre>;
  } else if (file || (observation && observation.diffStatus !== "empty")) {
    isStatusBlock = true;
    content = observation?.diffTruncated ? DIFF_COPY.truncatedPatch : DIFF_COPY.noPatchPreview;
  } else if (observation) {
    isStatusBlock = true;
    const emptyState = resolveDiffEmptyState({
      diffStatus: observation.diffStatus,
      diffReason: observation.diffReason,
      comparison,
    });
    content = (
      <Empty className="gap-2 py-8 px-4" data-testid="task-diff-empty">
        <EmptyHeader className="gap-1">
          <FileDiff aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
          <EmptyTitle className="text-xs font-medium">{emptyState.title}</EmptyTitle>
          <EmptyDescription className="text-xs">{emptyState.description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div ref={layoutRef} className="task-diff" data-testid="task-diff">
      <div className="task-diff-toolbar">
        <div
          className="task-diff-comparison"
          data-testid="task-diff-comparison"
          title={comparison.directionLabel}
          aria-label={comparison.ariaLabel}
        >
          <span className="task-diff-compare-side">
            <span className="task-diff-compare-role">{comparison.baseRole}</span>
            <span className="task-diff-compare-ref" data-testid="task-diff-base-ref" title={comparison.baseLabel}>
              {comparison.baseLabel}
            </span>
          </span>
          <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="task-diff-compare-side">
            <span className="task-diff-compare-role">{comparison.candidateRole}</span>
            <span
              className="task-diff-compare-ref"
              data-testid="task-diff-candidate-ref"
              title={comparison.candidateLabel}
            >
              {comparison.candidateLabel}
            </span>
          </span>
        </div>
        <span className="task-diff-wide-count" data-testid="task-diff-file-count">{scopeStats.fileCountLabel}</span>
        <div className="task-diff-picker">
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger render={<Button ref={triggerRef} variant="ghost" size="xs" disabled={!files.length} data-testid="task-diff-picker" />}>
              {scopeStats.shortFileCountLabel} <ChevronDown aria-hidden="true" className="size-3" />
            </PopoverTrigger>
            <PopoverPopup align="start" initialFocus={searchRef} className="w-72 max-w-[calc(100vw-24px)]" viewportClassName="p-0!">
              <PopoverTitle className="sr-only">变更文件</PopoverTitle>
              <FileList files={files} patches={patches} selected={file?.path} searchRef={searchRef} onSelect={(path) => {
                selectFileManually(path);
                setPickerOpen(false);
              }} />
            </PopoverPopup>
          </Popover>
        </div>
        {scopeStats.hasChanges && (
          <span className="task-diff-stats" data-testid="task-diff-stats" aria-label={scopeStats.ariaSummary}>
            {scopeStats.additions > 0 && <span className="task-diff-stat-add">{scopeStats.additionsLabel}</span>}
            {scopeStats.additions > 0 && scopeStats.deletions > 0 ? " " : null}
            {scopeStats.deletions > 0 && <span className="task-diff-stat-del">{scopeStats.deletionsLabel}</span>}
          </span>
        )}
        <div className="ms-auto flex shrink-0 items-center gap-1">
          <SegmentedControl size="sm" role="group" aria-label="Diff 布局模式" className="p-0.5">
            <SegmentedControlItem
              data-testid="task-diff-mode-unified"
              aria-label="统一视图"
              aria-pressed={effectiveViewMode === "unified"}
              data-checked={effectiveViewMode === "unified" ? "" : undefined}
              title="统一视图"
              className="h-5 px-1.5 text-xs"
              onClick={() => setViewMode("unified")}
            >
              <Rows3 aria-hidden="true" className="size-3" />
              <span className="hidden sm:inline">统一</span>
            </SegmentedControlItem>
            <SegmentedControlItem
              data-testid="task-diff-mode-split"
              aria-label="分栏视图"
              aria-pressed={effectiveViewMode === "split"}
              data-checked={effectiveViewMode === "split" ? "" : undefined}
              title={canSplit ? "分栏视图" : "分栏视图（拉宽面板启用）"}
              className="h-5 px-1.5 text-xs"
              onClick={() => setViewMode("split")}
            >
              <Columns2 aria-hidden="true" className="size-3" />
              <span className="hidden sm:inline">分栏</span>
            </SegmentedControlItem>
          </SegmentedControl>
          <Button size="icon-xs" variant="ghost" aria-label="刷新 Diff" title="刷新 Diff" disabled={request.fetching}
            onClick={request.refresh}>
            {request.fetching ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden="true" className="size-3.5" />}
          </Button>
          {delivery}
        </div>
      </div>
      {(signals || observation?.diffTruncated || (request.failed && observation)) && (
        <div className="task-diff-signals">
          {signals}
          {observation?.diffTruncated && (
            <Badge size="sm" variant="warning">{DIFF_COPY.truncatedBadge}</Badge>
          )}
          {request.failed && observation && (
            <Badge size="sm" variant="error" role="alert">刷新失败</Badge>
          )}
        </div>
      )}
      <div className="task-diff-workspace" data-has-files={files.length > 0}>
        {files.length > 0 && (
          <nav ref={navRef} className="task-diff-nav" aria-label="变更文件" data-testid="task-diff-nav">
            <FileList files={files} patches={patches} selected={file?.path} onSelect={selectFileManually} scrollable />
          </nav>
        )}
        <section ref={detailRef} className="task-diff-detail" aria-label="文件差异">
          {file && (
            <div className="task-diff-file-head">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                data-testid="task-diff-file-collapse"
                aria-expanded={!isFileCollapsed}
                aria-label={isFileCollapsed ? "展开文件差异" : "折叠文件差异"}
                title={isFileCollapsed ? "展开文件差异" : "折叠文件差异"}
                className="size-5 shrink-0 text-muted-foreground"
                onClick={() => toggleFileCollapsed(file.path)}
              >
                {isFileCollapsed ? (
                  <ChevronRight aria-hidden="true" className="size-3.5" />
                ) : (
                  <ChevronDown aria-hidden="true" className="size-3.5" />
                )}
              </Button>
              <span
                className="task-diff-file-status"
                data-status={file.status}
                title={formatFileStatusLabel(file.status)}
                aria-label={`状态：${formatFileStatusLabel(file.status)}`}
              >
                {file.status}
              </span>
              <div className="min-w-0 flex-1" data-testid="task-diff-selected"><FileName path={file.path} /></div>
              {selectedFileStats?.hasStats && (
                <span className="task-diff-file-head-stats" aria-hidden="true">
                  {selectedFileStats.additions > 0 && (
                    <span className="task-diff-stat-add">+{selectedFileStats.additions}</span>
                  )}
                  {selectedFileStats.deletions > 0 && (
                    <span className="task-diff-stat-del">{DIFF_MINUS_SIGN}{selectedFileStats.deletions}</span>
                  )}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-0.5">
                <Button size="icon-xs" variant="ghost" aria-label="上一个文件" title="上一个文件" disabled={selectedIndex === 0}
                  onClick={() => selectFileManually(files[selectedIndex - 1]!.path)}>
                  <ChevronLeft aria-hidden="true" className="size-3.5" />
                </Button>
                <span className="px-1 text-xs text-muted-foreground tabular-nums">{selectedIndex + 1}/{files.length}</span>
                <Button size="icon-xs" variant="ghost" aria-label="下一个文件" title="下一个文件" disabled={selectedIndex === files.length - 1}
                  onClick={() => selectFileManually(files[selectedIndex + 1]!.path)}>
                  <ChevronRight aria-hidden="true" className="size-3.5" />
                </Button>
                <Toggle
                  size="xs"
                  pressed={wrap}
                  onPressedChange={setWrap}
                  aria-label="自动换行"
                  title="自动换行"
                  disabled={patch?.kind !== "text"}
                  className="data-pressed:bg-brand-soft data-pressed:text-brand"
                >
                  <WrapText aria-hidden="true" className="size-3.5" />
                </Toggle>
                <Button size="icon-xs" variant="ghost" aria-label="引用该文件到输入框" title="引用该文件到输入框"
                  onClick={() => onMention(file.path)}>
                  <AtSign aria-hidden="true" className="size-3.5" />
                </Button>
                {canOpenInLocalEditor && worktreePath && (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    data-testid="task-diff-open-editor-btn"
                    aria-label="在本地编辑器打开此文件"
                    title="在本地编辑器打开此文件"
                    onClick={() => {
                      const fullPath = joinDesktopPath(worktreePath, file.path);
                      void openInDesktopEditor({
                        path: fullPath,
                        line: activeLineTarget?.path === file.path ? activeLineTarget.line : undefined,
                        nodeId,
                      }).catch((err) => {
                        showToast(err instanceof Error ? err.message : String(err), "error");
                      });
                    }}
                  >
                    <Code2 aria-hidden="true" className="size-3.5" />
                  </Button>
                )}
              </div>
            </div>
          )}
          <ScrollArea
            key={file?.path}
            className="task-diff-patch"
            data-wrap={wrap}
            data-diff-layout={effectiveViewMode}
            data-split-available={canSplit ? "true" : "false"}
            overscrollContain
            viewportProps={{ "data-testid": "task-diff-patch" }}
          >
            {isStatusBlock ? (
              <div className="task-diff-message" role={isErrorBlock ? "alert" : "status"}>
                {content}
              </div>
            ) : (
              content
            )}
          </ScrollArea>
        </section>
      </div>
      {diffComments.length > 0 && (
        <div className="task-diff-comments-bar" data-testid="task-diff-comments-bar">
          <Badge size="sm" variant="info">
            {diffComments.length} 条批注
          </Badge>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            {onClearDiffComments && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={sendingFix}
                onClick={onClearDiffComments}
              >
                <Trash2 aria-hidden="true" className="size-3" />
                <span>清空</span>
              </Button>
            )}
            {onInsertDiffComments && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="task-diff-comments-to-composer"
                disabled={sendingFix}
                onClick={onInsertDiffComments}
              >
                放入输入框
              </Button>
            )}
            {onSendDiffCommentsFix && (
              <Button
                type="button"
                size="xs"
                data-testid="task-diff-comments-send-fix"
                loading={sendingFix}
                disabled={sendingFix}
                onClick={onSendDiffCommentsFix}
              >
                <Send aria-hidden="true" className="size-3" />
                <span>发送修复</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
