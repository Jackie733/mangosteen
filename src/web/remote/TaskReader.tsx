import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDown, ChevronDown, FileDiff } from "lucide-react";
import { BrandMark } from "../components/BrandMark.tsx";
import { RemoteMarkdown } from "../components/mangosteen/MarkdownContent.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogPrimitive, DialogTitle } from "../components/ui/dialog.tsx";
import { indexFilePatches } from "../lib/taskDiff.ts";
import { type Changes, type Conversation, taskPath, useSnapshot } from "./data.ts";
import { Failure, Loading } from "./Feedback.tsx";
import { TaskActions } from "./TaskActions.tsx";
import type { Delta } from "./useRemoteSync.ts";

function DiffFiles({ project, task }: { project: string; task: string }) {
  const { data, error, stale } = useSnapshot<Changes>(taskPath(project, task, true));
  const patches = useMemo(() => indexFilePatches(data?.observation), [data]);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (error) return <Failure error={error} />;
  if (!data) return <Loading />;
  const { diffStats, observation } = data;
  return (
    <div className="min-h-0 overflow-y-auto overscroll-contain pb-6" data-testid="remote-files">
      <p className="flex items-center gap-3 bg-surface px-4 py-3 text-sm font-medium tabular-nums">
        {diffStats.filesChanged} 个文件
        <span className="text-success">+{diffStats.additions}</span>
        <span className="text-destructive">−{diffStats.deletions}</span>
      </p>
      {stale && <p role="status" className="px-4 text-warning">同步失败，显示上次记录。</p>}
      {(observation.diffTruncated || observation.filesTruncated) &&
        <p className="px-4 pb-3 text-sm text-warning">仅显示部分变更，完整内容请在主控查看。</p>}
      {!observation.files.length && <p className="p-4 text-muted-foreground">
        {observation.diffStatus === "unavailable" ? "无法获取当前差异。" : "没有文件变更。"}
      </p>}
      {observation.files.map(file => {
        const patch = patches.get(file.path);
        const open = expanded === file.path;
        return (
          <div key={file.path} className="border-t">
            <button onClick={() => setExpanded(open ? null : file.path)} aria-expanded={open}
              className="flex min-h-12 w-full items-center gap-2 px-4 py-3 text-left font-mono text-sm">
              <ChevronDown className={`size-4 shrink-0 ${open ? "" : "-rotate-90"}`} />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
              <span className="rounded bg-surface px-2 py-1 text-xs text-muted-foreground">{file.status}</span>
            </button>
            {open && (patch?.body ? (
              <pre tabIndex={0} className="max-h-[55dvh] overflow-auto bg-surface py-2 font-mono text-xs leading-5">
                {patch.body.split("\n").map((line, index) => (
                  <span key={index} className={`block min-w-full w-fit px-4 ${line.startsWith("+") ? "bg-success/10 text-success" :
                    line.startsWith("-") ? "bg-destructive/10 text-destructive" : line.startsWith("@@") ? "text-brand" : ""}`}>{line}{"\n"}</span>
                ))}
              </pre>
            ) : <p className="px-4 pb-3 text-muted-foreground">{patch?.kind === "binary" ? "二进制文件" : "没有可预览的文本差异。"}</p>)}
          </div>
        );
      })}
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
          <DialogHeader><DialogTitle>代码变更</DialogTitle></DialogHeader>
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
