import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, CircleCheck, MessageCircleQuestion, Radio, ShieldCheck, Square } from "lucide-react";
import { reqJson } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { Button } from "../components/ui/button.tsx";
import type { remoteControls } from "../../hub/remote_actions.ts";
import { gatewayAuthRequired, reloadForGatewayAuth } from "./data.ts";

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
      if (gatewayAuthRequired(error)) {
        if (path) clear();
        reloadForGatewayAuth();
        return;
      }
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
    <section aria-label="任务操作" className="remote-actions shrink-0 overflow-y-auto overscroll-contain px-4 py-2">
      {(pending || note) && <div role="status" className="flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground">
        {note === "已接受" && <CircleCheck aria-hidden className="size-4 text-success" />}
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
        {(controls.stop || question) && <div className="flex items-center justify-between gap-2 border-t pt-2">
          <span className="flex items-center gap-2 text-sm font-medium">
            {question ? <><MessageCircleQuestion className="size-5 text-warning" />等待你的回答</> :
              <><Radio className="size-5 text-success" />当前运行</>}
          </span>
          {controls.stop && <Button variant="ghost" className="gap-1 rounded-full text-destructive" onClick={() => {
            if (window.confirm("停止这次运行？已产生的改动将保留。")) {
              void request("/api/tasks/" + task + "/stop", { runId: controls.runId });
            }
          }}><Square />停止运行</Button>}
        </div>}
        {question && <form key={question.id} className="grid gap-3 py-2" onSubmit={event => {
          event.preventDefault();
          const content = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, v]) => String(v).trim()));
          if (!Object.keys(content).length) {
            setNote("请至少填写一项后再提交。");
            return;
          }
          void request("/api/runs/" + controls.runId + "/elicitations/" + question.id, {
            runId: controls.runId, elicitationId: question.id, action: "accept", content,
          });
        }}>
          <p className="text-lg font-medium [overflow-wrap:anywhere]">{question.message}</p>
          {question.fields.map(f => <label key={f.key} className="grid min-w-0 gap-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {f.title}
            {f.description && <span className="text-muted-foreground">{f.description}</span>}
            {f.options ? <select className="h-11 w-full min-w-0 rounded-xl border bg-surface px-3 text-lg text-foreground focus-visible:outline-brand" name={f.key} required={f.required}>
              <option value="">请选择</option>
              {f.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select> : <input name={f.key} autoComplete="off" maxLength={500} required={f.required}
              className="h-11 w-full min-w-0 rounded-xl border bg-surface px-3 text-lg text-foreground focus-visible:outline-brand" />}
          </label>)}
          <Button type="submit" size="lg" className="remote-primary">提交回答</Button>
        </form>}
        {controls.canSend && <form className="remote-composer" onSubmit={e => {
          e.preventDefault();
          void request("/api/tasks/" + task + "/turns", { revision: controls.revision, text: text.trim() });
        }}>
          <textarea aria-label="询问 Codex · 只读沙箱" rows={2}
            className="block w-full resize-none bg-transparent px-2 py-1 text-lg outline-none"
            maxLength={1000} value={text} onChange={e => setText(e.target.value)} placeholder="输入问题或规划需求…" />
          <div className="mt-1 flex flex-wrap items-center gap-2 pl-2 text-xs text-muted-foreground">
            <span className="mr-auto flex items-center gap-1"><ShieldCheck className="size-4" />Codex · 只读沙箱</span>
            <span className="tabular-nums">{text.trimStart().startsWith("/") ? "不支持斜杠命令" : text.length + " / 1000"}</span>
            <Button type="submit" className="remote-primary gap-1" disabled={!text.trim() || text.trimStart().startsWith("/")}>
              <ArrowUp />发送
            </Button>
          </div>
        </form>}
      </fieldset>}
    </section>
  );
}
