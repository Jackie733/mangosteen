import { useEffect, useMemo, useRef, useState } from "react";
import { AtSign, Check, Copy, FileCode2, RefreshCw, X } from "lucide-react";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { getCachedHighlighter, loadCodeHighlighter } from "../../lib/codeHighlightLoader.ts";
import { cn } from "../../lib/utils.ts";
import { useRepoFilePreviewQuery } from "../../queries.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Spinner } from "../ui/spinner.tsx";
import type { RepoFileTarget } from "./MangosteenWorkspace.tsx";

export const REPO_FILE_LINE_WINDOW = 400;
export const REPO_FILE_MAX_RENDERED_LINES = 1200;
const FULL_FILE_HIGHLIGHT_LINE_LIMIT = 1500;

export function computeRepoFileWindow(
  totalLines: number,
  targetStartLine?: number,
  targetEndLine?: number,
  windowSize = REPO_FILE_LINE_WINDOW,
): { start: number; end: number } {
  if (totalLines <= 0) return { start: 0, end: 0 };
  const safeWindow = Math.max(1, Math.floor(windowSize));
  if (totalLines <= safeWindow) return { start: 0, end: totalLines };
  if (targetStartLine !== undefined && Number.isFinite(targetStartLine) && targetStartLine >= 1) {
    const focusStart = Math.max(0, Math.min(totalLines - 1, Math.floor(targetStartLine) - 1));
    const rawEnd = targetEndLine !== undefined && Number.isFinite(targetEndLine) ? Math.floor(targetEndLine) - 1 : focusStart;
    const focusEnd = Math.max(focusStart, Math.min(totalLines - 1, rawEnd));
    const focusSpan = focusEnd - focusStart + 1;
    const effectiveSize = Math.min(totalLines, Math.max(safeWindow, Math.min(focusSpan + 80, REPO_FILE_MAX_RENDERED_LINES)));
    const contextBefore = Math.max(40, Math.floor((effectiveSize - Math.min(focusSpan, effectiveSize)) / 2));
    let start = Math.max(0, Math.min(totalLines - effectiveSize, focusStart - contextBefore));
    if (focusStart < start) start = focusStart;
    const end = Math.min(totalLines, start + effectiveSize);
    return { start, end };
  }
  return { start: 0, end: Math.min(totalLines, safeWindow) };
}

function inferLangFromPath(filePath: string): string {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const lowerBase = base.toLowerCase();
  if (lowerBase === "dockerfile" || lowerBase.startsWith("dockerfile.")) return "dockerfile";
  if (lowerBase === "makefile") return "bash";
  const dot = lowerBase.lastIndexOf(".");
  return dot >= 0 ? lowerBase.slice(dot + 1) : "";
}

/**
 * Splits highlight.js HTML across newlines while cleanly closing and reopening
 * any active `<span ...>` wrappers so multiline comments/strings stay valid per line.
 */
function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split("\n");
  const out: string[] = [];
  const openTags: string[] = [];
  const tagRe = /<\/?span\b[^>]*>/gi;

  for (const line of rawLines) {
    const prefix = openTags.join("");
    let match: RegExpExecArray | null;
    tagRe.lastIndex = 0;
    while ((match = tagRe.exec(line)) !== null) {
      const token = match[0]!;
      if (token.startsWith("</")) {
        openTags.pop();
      } else {
        openTags.push(token);
      }
    }
    const suffix = "</span>".repeat(openTags.length);
    out.push(`${prefix}${line}${suffix}`);
  }
  return out;
}

function formatSourceLabel(source: "worktree" | "commit" | "main"): string {
  if (source === "worktree") return "Worktree";
  if (source === "commit") return "已交付快照";
  return "主仓库";
}

export function RepoFilePreview({
  projectId,
  taskId,
  target,
  isClosed,
  onMention,
  onClose,
}: {
  projectId: string | null;
  taskId: string;
  target: RepoFileTarget;
  isClosed: boolean;
  onMention: (path: string, startLine?: number, endLine?: number) => void;
  onClose: () => void;
}) {
  const { data, isLoading, isFetching, isError, error, refetch } = useRepoFilePreviewQuery(
    projectId,
    taskId,
    target.path,
    Boolean(target.path),
  );
  const [highlighterReady, setHighlighterReady] = useState(() => Boolean(getCachedHighlighter()));
  const [copiedPath, setCopiedPath] = useState(false);
  const [windowOverride, setWindowOverride] = useState<{ key: string; start: number; end: number } | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (highlighterReady) return;
    let cancelled = false;
    void loadCodeHighlighter().then(() => {
      if (!cancelled) setHighlighterReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [highlighterReady]);

  const rawLines = useMemo(() => {
    if (!data || data.binary) return [];
    return data.content.replace(/\r\n/g, "\n").split("\n");
  }, [data]);

  const startLine = target.line;
  const endLine = target.endLine ?? target.line;
  const windowKey = `${data?.path ?? ""}::${target.id}::${startLine ?? ""}::${endLine ?? ""}`;

  const defaultWindow = useMemo(
    () => computeRepoFileWindow(rawLines.length, startLine, endLine),
    [rawLines.length, startLine, endLine],
  );

  const activeWindow = useMemo(() => {
    if (windowOverride && windowOverride.key === windowKey) {
      const start = Math.max(0, Math.min(rawLines.length, windowOverride.start));
      const end = Math.max(start, Math.min(rawLines.length, windowOverride.end));
      return { start, end };
    }
    return defaultWindow;
  }, [defaultWindow, rawLines.length, windowKey, windowOverride]);

  const visibleLines = useMemo(
    () => rawLines.slice(activeWindow.start, activeWindow.end),
    [activeWindow.end, activeWindow.start, rawLines],
  );

  // Highlight full file for normal-sized files (preserves multiline comment/string state),
  // and highlight only the active line window for dense huge files so UI never stalls.
  const fullHighlightedLines = useMemo(() => {
    if (!data || data.binary || !highlighterReady || rawLines.length > FULL_FILE_HIGHLIGHT_LINE_LIMIT) return null;
    const fn = getCachedHighlighter();
    if (!fn) return null;
    const lang = inferLangFromPath(data.path);
    if (!lang) return null;
    const res = fn(data.content.replace(/\r\n/g, "\n"), lang);
    if (!res) return null;
    return splitHighlightedHtmlLines(res.html);
  }, [data, highlighterReady, rawLines.length]);

  const visibleHighlightedLines = useMemo(() => {
    if (fullHighlightedLines) {
      return fullHighlightedLines.slice(activeWindow.start, activeWindow.end);
    }
    if (!data || data.binary || !highlighterReady || visibleLines.length === 0) return null;
    const fn = getCachedHighlighter();
    if (!fn) return null;
    const lang = inferLangFromPath(data.path);
    if (!lang) return null;
    const res = fn(visibleLines.join("\n"), lang);
    if (!res) return null;
    return splitHighlightedHtmlLines(res.html);
  }, [activeWindow.end, activeWindow.start, data, fullHighlightedLines, highlighterReady, visibleLines]);

  const isWindowed = rawLines.length > activeWindow.end - activeWindow.start;
  const remainingAbove = activeWindow.start;
  const remainingBelow = Math.max(0, rawLines.length - activeWindow.end);

  const handleLoadEarlierLines = () => {
    const nextStart = Math.max(0, activeWindow.start - REPO_FILE_LINE_WINDOW);
    const nextEnd = Math.min(activeWindow.end, nextStart + REPO_FILE_MAX_RENDERED_LINES);
    setWindowOverride({ key: windowKey, start: nextStart, end: nextEnd });
  };

  const handleLoadLaterLines = () => {
    const nextEnd = Math.min(rawLines.length, activeWindow.end + REPO_FILE_LINE_WINDOW);
    const nextStart = Math.max(activeWindow.start, nextEnd - REPO_FILE_MAX_RENDERED_LINES);
    setWindowOverride({ key: windowKey, start: nextStart, end: nextEnd });
  };

  const handleJumpTop = () => {
    setWindowOverride({ key: windowKey, start: 0, end: Math.min(rawLines.length, REPO_FILE_LINE_WINDOW) });
    if (containerRef.current) containerRef.current.scrollTop = 0;
  };

  const handleJumpBottom = () => {
    const end = rawLines.length;
    const start = Math.max(0, end - REPO_FILE_LINE_WINDOW);
    setWindowOverride({ key: windowKey, start, end });
  };

  useEffect(() => {
    if (!startLine || !data || data.binary) return;
    const el = containerRef.current?.querySelector<HTMLElement>(`[data-line="${startLine}"]`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "auto" });
    }
  }, [target.id, startLine, data?.path, data?.binary, activeWindow.start, activeWindow.end]);

  const resolvedPath = data?.path ?? target.path;

  const handleCopyPath = () => {
    const loc =
      startLine !== undefined
        ? `${resolvedPath}:${startLine}${endLine && endLine !== startLine ? `-${endLine}` : ""}`
        : resolvedPath;
    void copyTextToClipboard(loc).then((ok) => {
      if (!ok) return;
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1500);
    });
  };

  return (
    <div
      data-testid="repo-file-preview"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Flat sticky header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span
            data-testid="repo-file-preview-path"
            title={resolvedPath}
            className="min-w-0 truncate font-mono text-xs font-medium text-foreground"
          >
            {resolvedPath}
          </span>
          {startLine !== undefined && (
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              L{startLine}
              {endLine && endLine !== startLine ? `-L${endLine}` : ""}
            </span>
          )}
          {data && (
            <Badge size="sm" variant="secondary" className="h-5 shrink-0 px-1.5 text-xs">
              {formatSourceLabel(data.source)}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title="复制路径"
            aria-label="复制路径"
            onClick={handleCopyPath}
          >
            {copiedPath ? <Check aria-hidden="true" className="size-3.5 text-success-foreground" /> : <Copy aria-hidden="true" className="size-3.5" />}
          </Button>
          {!isClosed && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              title="引用到输入框"
              aria-label={`引用 ${resolvedPath}`}
              onClick={() => onMention(resolvedPath, startLine, endLine)}
            >
              <AtSign aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title="刷新"
            aria-label="刷新源码预览"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <RefreshCw aria-hidden="true" className={cn("size-3.5", isFetching && "animate-spin")} />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title="关闭预览"
            aria-label="关闭源码预览"
            data-testid="repo-file-preview-close"
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {data?.truncated && (
        <div className="shrink-0 border-b border-border bg-[var(--surface-sunken)] px-4 py-1.5 text-xs text-muted-foreground tabular-nums">
          仅展示前 512 KB（共 {(data.sizeBytes / 1024).toFixed(1)} KB）
        </div>
      )}

      <div
        ref={containerRef}
        data-vaul-no-drag=""
        className="min-h-0 flex-1 overflow-auto bg-background font-mono text-xs leading-5"
      >
        {isLoading && !data ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>正在读取源码…</span>
          </div>
        ) : isError ? (
          <div role="alert" className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center text-xs text-muted-foreground">
            <span>{error instanceof Error ? error.message : "无法读取文件内容"}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void refetch()}>
              重试
            </Button>
          </div>
        ) : !data ? null : data.binary ? (
          <div className="flex items-center justify-center px-6 py-12 text-xs text-muted-foreground">
            二进制文件（{(data.sizeBytes / 1024).toFixed(1)} KB），暂不支持文本预览。
          </div>
        ) : (
          <>
            {remainingAbove > 0 && (
              <div
                data-testid="repo-file-window-above"
                className="flex items-center justify-between gap-2 border-b border-border bg-[var(--surface-sunken)] px-4 py-1.5 font-sans text-xs text-muted-foreground"
              >
                <span className="tabular-nums">
                  上方已折叠 {remainingAbove} 行（当前显示 L{activeWindow.start + 1}–L{activeWindow.end} / 共 {rawLines.length} 行）
                </span>
                <div className="flex items-center gap-1.5">
                  <Button type="button" size="xs" variant="outline" onClick={handleLoadEarlierLines}>
                    向上显示 {Math.min(REPO_FILE_LINE_WINDOW, remainingAbove)} 行
                  </Button>
                  <Button type="button" size="xs" variant="ghost" onClick={handleJumpTop}>
                    回到顶部
                  </Button>
                </div>
              </div>
            )}
            <table className="w-full border-collapse">
              <tbody>
                {visibleLines.map((lineText, idx) => {
                  const lineNum = activeWindow.start + idx + 1;
                  const targeted =
                    startLine !== undefined && endLine !== undefined && lineNum >= startLine && lineNum <= endLine;
                  const html = visibleHighlightedLines?.[idx];
                  return (
                    <tr
                      key={lineNum}
                      data-line={lineNum}
                      data-targeted={targeted ? "true" : undefined}
                      className={cn(
                        "repo-file-line align-top",
                        targeted && "bg-brand-soft",
                      )}
                    >
                      <td
                        className={cn(
                          "w-12 shrink-0 select-none border-r border-border/60 px-2.5 text-right text-xs text-muted-foreground/75 tabular-nums",
                          targeted && "border-l-2 border-l-brand font-medium text-brand",
                        )}
                      >
                        {lineNum}
                      </td>
                      <td className="px-3 whitespace-pre text-foreground">
                        {html !== undefined ? (
                          <span className="hljs" dangerouslySetInnerHTML={{ __html: html || " " }} />
                        ) : (
                          lineText || " "
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {remainingBelow > 0 && (
              <div
                data-testid="repo-file-window-below"
                className="flex items-center justify-between gap-2 border-t border-border bg-[var(--surface-sunken)] px-4 py-1.5 font-sans text-xs text-muted-foreground"
              >
                <span className="tabular-nums">
                  {isWindowed
                    ? `下方剩余 ${remainingBelow} 行（当前显示 L${activeWindow.start + 1}–L${activeWindow.end} / 共 ${rawLines.length} 行）`
                    : `下方剩余 ${remainingBelow} 行`}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button type="button" size="xs" variant="outline" onClick={handleLoadLaterLines}>
                    向下显示 {Math.min(REPO_FILE_LINE_WINDOW, remainingBelow)} 行
                  </Button>
                  <Button type="button" size="xs" variant="ghost" onClick={handleJumpBottom}>
                    跳到底部
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
