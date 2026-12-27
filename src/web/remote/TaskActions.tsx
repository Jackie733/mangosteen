import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Send, Square } from "lucide-react";
import { reqJson } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { Button } from "../components/ui/button.tsx";
import type { remoteControls } from "../../hub/remote_actions.ts";

export type Controls = ReturnType<typeof remoteControls>;
type Outcome = { status: "pending" | "accepted" };
type Props = {
  project: string;
  task: string;
  controls: Controls;
  disabled: boolean;
  onExpired: () => void;
};

function pendingId(key: string) {
  try {
    const id = sessionStorage.getItem(key);
    return id && /^[a-f0-9-]{36}$/.test(id) ? id : null;
  } catch { return null; }
}

export function TaskActions({ project, task, controls, disabled, onExpired }: Props) {
  const client = useQueryClient();
  const key = "mgs.pending." + project + "/" + task;
  const [pending, setPending] = useState(() => pendingId(key));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [text, setText] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const question = controls.questions[0];

  function clear() {
    try { sessionStorage.removeItem(key); } catch { /* Session storage may be disabled. */ }
    setPending(null);
  }

  // A lost response is ambiguous. Only the receipt ID survives a reload. Never replay a POST.
  async function request(path?: string, payload?: object) {
    if (disabled || active.current || !navigator.onLine || (path && pending)) return;
    const id = path ? crypto.randomUUID() : pending;
    if (!id) return;
    const controller = new AbortController();
    active.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    setBusy(true);
    setPending(id);
    setNote("");
    try {
      if (path) {
        try { sessionStorage.setItem(key, id); } catch {
          clear();
          setNote("无法保存请求编号，请在允许会话存储的浏览器中操作。");
          return;
        }
      }
      const result = await reqJson<Outcome>(
        path ? path + "?project=" + project : "/api/remote/requests/" + id + "?project=" + project + "&task=" + task,
        { method: path ? "POST" : "GET", cache: "no-store", redirect: "error", signal: controller.signal,
          body: path ? JSON.stringify({ requestId: id, taskId: task, ...payload }) : undefined },
      );
      if (result?.status === "accepted") {
        clear();
        setNote("已接受");
        setText("");
        void client.invalidateQueries();
      }
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) return onExpired();
        if (error.status === 409 || error.status === 403 || error.status === 429 || error.status === 413) {
          clear();
          setNote(error.status === 409 ? "任务已变化，请核对最新状态。" :
            error.status === 413 ? "内容过长，请缩短后再提交。" :
            error.status === 429 ? "操作过于频繁，请稍后再试。" : "当前操作不可用，请核对权限。");
          void client.invalidateQueries();
        }
      }
    } finally {
      window.clearTimeout(timeout);
      active.current = null;
      setBusy(false);
    }
  }

  if (!controls.stop && !controls.canSend && !question && !pending && !note) return null;
  return (
    <section aria-label="任务操作" className="max-h-[40dvh] shrink-0 overflow-y-auto border-t px-4 py-2">
      {(pending || note) && <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
        {busy ? "发送中…" : pending ? "结果待确认" : note}
        {pending && !busy && <>
          <Button variant="outline" disabled={disabled} onClick={() => void request()}>查询结果</Button>
          <Button variant="ghost" onClick={() => {
            if (window.confirm("请先核对主控记录。关闭提示不会停止已派发的操作。")) clear();
          }}>已核对</Button>
          <span className="w-full break-all font-mono text-xs text-muted-foreground">{pending}</span>
        </>}
      </div>}
      {!pending && <fieldset disabled={disabled || busy} className="min-w-0 disabled:opacity-60">
        {controls.stop && <div className="flex items-center justify-between gap-3">
          <span className="text-sm">{question ? "等待你的回答" : "当前运行"}</span>
          <Button size="lg" variant="outline" className="text-destructive" onClick={() => {
            if (window.confirm("停止这次运行？已产生的改动将保留。")) {
              void request("/api/tasks/" + task + "/stop", { runId: controls.runId });
            }
          }}><Square />停止运行</Button>
        </div>}
        {question && <form key={question.id} className="grid gap-3 py-2" onSubmit={event => {
          event.preventDefault();
          const content = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, v]) => String(v).trim()));
          void request("/api/runs/" + controls.runId + "/elicitations/" + question.id, {
            runId: controls.runId, elicitationId: question.id, action: "accept", content,
          });
        }}>
          <p className="font-medium [overflow-wrap:anywhere]">{question.message}</p>
          {question.fields.map(f => <label key={f.key} className="grid min-w-0 gap-1 break-words text-sm">
            {f.title}
            {f.description && <span className="text-muted-foreground">{f.description}</span>}
            {f.options ? <select className="h-11 w-full rounded border bg-background px-2 text-lg" name={f.key} required={f.required}>
              <option value="">请选择</option>
              {f.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select> : <input name={f.key} autoComplete="off" maxLength={500} required={f.required}
              className="h-11 w-full rounded border bg-background px-2 text-lg" />}
          </label>)}
          <Button type="submit" size="lg">提交回答</Button>
        </form>}
        {controls.canSend && <form onSubmit={e => {
          e.preventDefault();
          void request("/api/tasks/" + task + "/turns", { revision: controls.revision, text: text.trim() });
        }}>
          <label className="grid gap-1 text-xs text-muted-foreground">
            询问 Codex · 只读沙箱
            <textarea rows={2} className="w-full resize-none rounded-lg border bg-background p-2 text-lg text-foreground"
              maxLength={1000} value={text} onChange={e => setText(e.target.value)} placeholder="输入问题或规划需求…" />
          </label>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            {text.trimStart().startsWith("/") ? "不支持斜杠命令" : text.length + " / 1000"}
            <Button type="submit" size="lg" disabled={!text.trim() || text.trimStart().startsWith("/")}>
              <Send />发送
            </Button>
          </div>
        </form>}
      </fieldset>}
    </section>
  );
}
