import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDown, ArrowRight, ChevronDown, FileDiff, Search, WrapText, X } from "lucide-react";
import { BrandMark } from "../components/BrandMark.tsx";
import { RemoteMarkdown } from "../components/mangosteen/MarkdownContent.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogPrimitive, DialogTitle } from "../components/ui/dialog.tsx";
import {
  DIFF_COPY,
  DIFF_MINUS_SIGN,
  DIFF_SURFACE_TITLE,
  formatFileStatusLabel,
  resolveDiffComparison,
  resolveDiffEmptyState,
  resolveDiffScopeStats,
  resolveFileLineStats,
} from "../lib/diffLabels.ts";
import { DIFF_LINE_WINDOW, indexFilePatches, readPatchRows } from "../lib/taskDiff.ts";
import { type Changes, type Conversation, taskPath, useSnapshot } from "./data.ts";
import { Failure, Loading } from "./Feedback.tsx";
import { TaskActions } from "./TaskActions.tsx";
import type { Delta } from "./useRemoteSync.ts";

function RemotePatchPreview({ body, wrap }: { body: string; wrap: boolean }) {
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
        data-testid="remote-diff-patch"
        data-wrap={wrap}
        className={`max-h-[55dvh] overflow-auto py-2 font-mono text-xs leading-5 ${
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
            data-testid="remote-diff-expand-lines"
            onClick={() => setExpandedAll(true)}
          >
            展开剩余 +{rows.length - DIFF_LINE_WINDOW} 行
          </Button>
        </div>
      )}
    </div>
  );
}

function DiffFiles({ project, task }: { project: string; task: string }) {
  const { data, error, stale } = useSnapshot<Changes>(taskPath(project, task, true));
  const patches = useMemo(() => indexFilePatches(data?.observation), [data]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [search, setSearch] = useState("");
  if (error) return <Failure error={error} />;
  if (!data) return <Loading />;
  const { diffStats, observation } = data;
  const comparison = resolveDiffComparison(data.comparison);
  const scopeStats = resolveDiffScopeStats({
    stats: diffStats,
    displayedFilesCount: observation.files.length,
    filesTruncated: observation.filesTruncated,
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        data-testid="remote-diff-comparison"
        title={comparison.directionLabel}
        aria-label={comparison.ariaLabel}
        className="flex shrink-0 min-w-0 items-center gap-1.5 border-b border-border bg-surface px-4 py-2 text-xs"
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
        data-testid="remote-diff-summary"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2.5 text-sm font-medium tabular-nums"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span data-testid="remote-diff-file-count">{scopeStats.fileCountLabel}</span>
          {scopeStats.hasChanges && (
            <span
              data-testid="remote-diff-stats"
              aria-label={scopeStats.ariaSummary}
              className="inline-flex items-center gap-2 font-mono text-xs"
            >
              <span className="text-success-foreground">{scopeStats.additionsLabel}</span>
              <span className="text-destructive">{scopeStats.deletionsLabel}</span>
            </span>
          )}
        </div>
        {observation.files.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant={wrap ? "secondary" : "ghost"}
            aria-pressed={wrap}
            aria-label="自动换行"
            data-testid="remote-diff-wrap-toggle"
            className="shrink-0"
            onClick={() => setWrap((prev) => !prev)}
          >
            <WrapText aria-hidden="true" className="size-3.5" />
            <span>换行</span>
          </Button>
        )}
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
              className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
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

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6" data-testid="remote-files">
        {stale && <p role="status" className="px-4 pt-2 text-xs text-warning">同步失败，显示上次记录。</p>}
        {(observation.diffTruncated || observation.filesTruncated) && (
          <p className="px-4 pt-2 text-xs text-warning">{DIFF_COPY.remoteTruncatedNotice}</p>
        )}

        {!observation.files.length && (
          <div
            role="status"
            data-testid={emptyState.kind === "unavailable" ? "remote-diff-unavailable" : "remote-diff-empty"}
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

        {shownFiles.map(file => {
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
                      <span className="text-destructive">{DIFF_MINUS_SIGN}{lineStats.deletions}</span>
                    )}
                  </span>
                )}
              </button>
              {open && (patch?.kind === "text" && patch.body ? (
                <RemotePatchPreview key={file.path} body={patch.body} wrap={wrap} />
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

interface ReaderProps {
  project: string;
  task: string;
  onDelta: RefObject<((delta: Delta) => void) | null>;
  locked: boolean;
  connected: boolean;
  onExpired: () => void;
}

export function TaskReader({ project, task, onDelta, locked, connected, onExpired }: ReaderProps) {
  const { data, error, stale, dataUpdatedAt } = useSnapshot<Conversation>(taskPath(project, task));
  const [stream, setStream] = useState<{ id: string; text: string } | null>(null);
  const [diff, setDiff] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const detail = data?.detail;
  const messages = detail?.state.messages;

  useLayoutEffect(() => {
    onDelta.current = event => {
      if (event.projectId !== project || event.taskId !== task) return;
      setStream(previous => ({
        id: event.runId,
        text: ((previous?.id === event.runId ? previous.text : "") + event.text).slice(-65536),
      }));
    };
    return () => { onDelta.current = null; };
  }, [onDelta, project, task]);

  useLayoutEffect(() => {
    if (detail && !detail.isRunning) setStream(null);
  }, [detail, dataUpdatedAt]);
  const live = stream && !messages?.some(m => m.runId === stream.id && m.role === "assistant") ? stream.text : "";
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !following) return;
    const follow = () => { el.scrollTop = el.scrollHeight; };
    // The keyboard and composer can resize the reader even without a new message.
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [following, detail !== undefined, error]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [following, messages, live]);

  if (error) return <Failure error={error} />;
  if (!detail || !messages) return <Loading />;
  const status = stale ? "同步失败，显示上次记录" : detail.controls?.questions.length ? "等待回复" :
    detail.isRunning || live ? "运行中" : detail.state.status === "closed" ? "已关闭" : "会话记录";
  return <>
    <div className="remote-heading flex shrink-0 items-center gap-3 border-b px-4 py-3">
      <div className="min-w-0 flex-1">
        <h1 className="line-clamp-2 text-xl font-semibold [overflow-wrap:anywhere]">{detail.state.title}</h1>
        <span className={stale ? "text-xs text-warning" : "text-xs text-muted-foreground"}>{status}</span>
      </div>
      <Dialog open={diff && !locked} onOpenChange={setDiff}>
        <DialogPrimitive.Trigger render={<Button aria-label="查看变更" variant="ghost" className="h-11 gap-1 rounded-full bg-brand-soft px-3 text-brand" />}><FileDiff />变更</DialogPrimitive.Trigger>
        <DialogPopup className="remote-sheet" closeProps={{ "aria-label": "关闭变更" }}>
          <DialogHeader><DialogTitle>{DIFF_SURFACE_TITLE}</DialogTitle></DialogHeader>
          {diff && !locked && <DiffFiles project={project} task={task} />}
        </DialogPopup>
      </Dialog>
    </div>
    <div className="relative flex min-h-0 flex-1">
      <div className="remote-scroll min-w-0" data-testid="remote-messages" ref={viewport}
        onScroll={({ currentTarget: el }) => { setFollowing(el.scrollHeight - el.clientHeight - el.scrollTop < 48); }}>
        {detail.truncated && <p className="mb-4 text-center text-xs text-muted-foreground">仅显示最近的部分消息</p>}
        {!messages.length && !live && (
          <div className="flex min-h-full flex-col items-center justify-center gap-2 text-center">
            <BrandMark className="mb-1 size-10" />
            <p className="text-lg font-medium">{detail.controls?.canSend ? "继续这个任务" : "还没有消息"}</p>
            {detail.controls?.canSend && <p className="text-sm text-muted-foreground">可以询问代码细节，或让 Codex 拟定计划。</p>}
          </div>
        )}
        {messages.map(message => (
          <article key={message.id} className="mb-6 min-w-0" data-message={message.id}>
            <div className={"mb-2 flex items-center gap-2 text-xs text-muted-foreground" + (message.role === "user" ? " justify-end" : "")}>
              {message.role !== "user" && <BrandMark className="size-5" />}
              <span className="font-medium text-foreground">{message.role === "user" ? "你" : message.role === "reviewer" ? "审查" : "Agent"}</span>
              <time>{new Date(message.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
            </div>
            {message.role === "user" ?
              <p className="console-msg-reading ml-auto w-fit max-w-[90%] rounded-2xl rounded-tr-sm bg-brand-soft px-4 py-3 whitespace-pre-wrap [overflow-wrap:anywhere]">{message.text}</p> :
              <RemoteMarkdown text={message.text} />}
          </article>
        ))}
        {live && <div className="mb-4" data-testid="remote-live">
          <div className="mb-2 flex items-center gap-2 text-xs text-brand"><BrandMark className="size-5" />正在回复</div>
          <p className="console-msg-reading whitespace-pre-wrap [overflow-wrap:anywhere]">{live}</p>
        </div>}
      </div>
      {!following && <Button aria-label="回到最新消息" variant="outline" size="icon-xl"
        className="absolute bottom-3 left-1/2 size-11 -translate-x-1/2 rounded-full text-brand shadow-sm"
        onClick={() => setFollowing(true)}><ArrowDown /></Button>}
    </div>
    {detail.controls && <TaskActions task={task} project={project} controls={detail.controls}
      disabled={locked || !connected || stale} onExpired={onExpired} />}
  </>;
}
