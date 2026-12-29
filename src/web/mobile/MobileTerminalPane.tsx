import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CornerDownLeft,
  RotateCw,
  Send,
  Settings,
  ShieldAlert,
  Square,
  Terminal as TerminalIcon,
  Trash2,
} from "lucide-react";
import { api, type TerminalSessionInfo } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { LOCAL_NODE_ID, resolveNodeIdForProject } from "../lib/nodeScope.ts";
import { resolveWsUrl } from "../lib/runtimeTransport.ts";
import { useUiStore } from "../stores/uiStore.ts";

// Strip common ANSI CSI/OSC escape sequences so mobile read-only stream stays clean & legible.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const MAX_OUTPUT_CHARS = 80_000;

function cleanTerminalOutput(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function isRemoteTerminalForbidden(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.status === 403 || err.code === "forbidden") return true;
  }
  if (err instanceof Error) {
    return /403|forbidden|远程终端/i.test(err.message);
  }
  return false;
}

export function MobileTerminalPane({
  projectId,
  taskId,
  isClosed,
}: {
  projectId: string | null;
  taskId: string;
  isClosed: boolean;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);

  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const streamRef = useRef<HTMLPreElement | null>(null);

  const [session, setSession] = useState<TerminalSessionInfo | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [forbidden403, setForbidden403] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [status, setStatus] = useState<"running" | "exited">("running");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [output, setOutput] = useState("");
  const [command, setCommand] = useState("");
  const [bootNonce, setBootNonce] = useState(0);

  const sendInput = useCallback((data: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "input", data }));
    }
  }, []);

  useEffect(() => {
    const el = streamRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [output]);

  useEffect(() => {
    if (isClosed) return;
    let disposed = false;
    setConnecting(true);
    setConnected(false);
    setForbidden403(false);
    setErrorMsg(null);

    const attach = async () => {
      try {
        const res = await api.createTaskTerminal(
          taskId,
          { cols: 80, rows: 24, reuseExisting: bootNonce === 0 },
          projectId,
        );
        if (disposed) return;
        const info = res.terminal;
        sessionIdRef.current = info.id;
        setSession(info);
        setStatus(info.status);
        setExitCode(info.exitCode);

        const nodeId = resolveNodeIdForProject(projectId);
        const nodeSuffix = nodeId !== LOCAL_NODE_ID ? `&node=${encodeURIComponent(nodeId)}` : "";
        const wsUrl = resolveWsUrl(`/ws/terminal?termId=${encodeURIComponent(info.id)}${nodeSuffix}`);
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (disposed) {
            ws.close();
            return;
          }
          setConnecting(false);
          setConnected(true);
        };

        ws.onmessage = (ev) => {
          if (disposed) return;
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.type === "replay") {
              const cleaned = typeof msg.data === "string" ? cleanTerminalOutput(msg.data) : "";
              setOutput(cleaned.slice(-MAX_OUTPUT_CHARS));
              if (msg.status === "exited") {
                setStatus("exited");
                setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : null);
              } else {
                setStatus("running");
              }
            } else if (msg.type === "output" && typeof msg.data === "string") {
              const chunk = cleanTerminalOutput(msg.data);
              setOutput((prev) => (prev + chunk).slice(-MAX_OUTPUT_CHARS));
            } else if (msg.type === "exit") {
              setStatus("exited");
              setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : null);
            } else if (msg.type === "error" && typeof msg.message === "string") {
              showToast(msg.message, "error");
            }
          } catch {
            // ignore malformed frame
          }
        };

        ws.onclose = () => {
          if (!disposed) {
            setConnected(false);
            setConnecting(false);
          }
        };

        ws.onerror = () => {
          if (!disposed) {
            setConnected(false);
            setConnecting(false);
          }
        };
      } catch (err) {
        if (!disposed) {
          setConnecting(false);
          setConnected(false);
          if (isRemoteTerminalForbidden(err)) {
            setForbidden403(true);
            setErrorMsg(null);
          } else {
            setErrorMsg(err instanceof Error ? err.message : "启动终端失败");
          }
        }
      }
    };

    void attach();

    return () => {
      disposed = true;
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [bootNonce, isClosed, projectId, showToast, taskId]);

  const handleRestart = async () => {
    const prevId = sessionIdRef.current;
    if (prevId) {
      await api.closeTaskTerminal(taskId, prevId, projectId).catch(() => {});
      sessionIdRef.current = null;
    }
    setOutput("");
    setBootNonce((n) => n + 1);
  };

  const handleStop = async () => {
    const prevId = sessionIdRef.current;
    if (!prevId) return;
    try {
      await api.closeTaskTerminal(taskId, prevId, projectId);
      sessionIdRef.current = null;
      setStatus("exited");
      setConnected(false);
      showToast("已停止终端进程", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "停止终端失败", "error");
    }
  };

  const handleSendCommand = () => {
    if (!connected) return;
    const text = command;
    setCommand("");
    sendInput(`${text}\r`);
  };

  if (isClosed) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
        <span>任务已关闭，重新打开后可使用工作区终端。</span>
      </div>
    );
  }

  if (forbidden403) {
    return (
      <div
        data-testid="mobile-terminal-403-guide"
        className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-8 text-center"
      >
        <span className="grid size-12 place-items-center rounded-2xl bg-[var(--status-warning-soft)] text-[var(--status-warning-text)]">
          <ShieldAlert aria-hidden="true" className="size-6" />
        </span>
        <div className="max-w-xs space-y-1.5">
          <h3 className="text-base font-semibold text-foreground">
            需在本机设置开启远程终端
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            默认仅本机可用。如需在手机或局域网访问，请在本机「全局设置 → 通用 → 远程终端」中开启。
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 gap-1.5 rounded-xl px-4 text-sm"
            onClick={() => setGlobalSettingsOpen(true, "general")}
          >
            <Settings aria-hidden="true" className="size-4" />
            <span>打开全局设置</span>
          </Button>
          <Button
            type="button"
            className="mobile-primary min-h-11 gap-1.5 rounded-xl px-4 text-sm"
            onClick={() => setBootNonce((n) => n + 1)}
          >
            <RotateCw aria-hidden="true" className="size-4" />
            <span>重试连接</span>
          </Button>
        </div>
      </div>
    );
  }

  if (errorMsg) {
    return (
      <div
        data-testid="mobile-terminal-error"
        className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center"
      >
        <p className="text-sm font-medium text-destructive-foreground">{errorMsg}</p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 rounded-xl px-4"
          onClick={() => void handleRestart()}
        >
          重试
        </Button>
      </div>
    );
  }

  const cwdLabel = session?.cwd
    ? session.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
    : "";

  return (
    <div
      data-testid="mobile-terminal-pane"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Status & Controls bar */}
      <div
        data-vaul-no-drag=""
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-[var(--surface-sunken)] px-4 py-1.5 text-xs"
      >
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <Badge
            size="sm"
            className="tabular-nums"
            variant={
              connecting
                ? "info"
                : status === "running" && connected
                  ? "success"
                  : status === "exited"
                    ? "secondary"
                    : "warning"
            }
          >
            {connecting
              ? "连接中…"
              : status === "exited"
                ? `已退出${exitCode !== null ? ` (${exitCode})` : ""}`
                : connected
                  ? "运行中"
                  : "已断开"}
          </Badge>
          {cwdLabel && (
            <span className="truncate font-mono text-xs text-muted-foreground">{cwdLabel}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xl"
            aria-label="清屏"
            className="size-11 rounded-lg"
            onClick={() => setOutput("")}
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xl"
            aria-label="重启终端"
            className="size-11 rounded-lg"
            onClick={() => void handleRestart()}
          >
            <RotateCw aria-hidden="true" className="size-4" />
          </Button>
          {status === "running" && session && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              aria-label="停止终端"
              className="size-11 rounded-lg text-destructive-foreground"
              onClick={() => void handleStop()}
            >
              <Square aria-hidden="true" className="size-4" />
            </Button>
          )}
        </div>
      </div>

      {/* Read-only live terminal stream (data-vaul-no-drag protects scrolling) */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-[var(--surface-sunken)] p-3">
        {connecting && (
          <div className="pointer-events-none absolute inset-0 z-[var(--z-panel)] flex items-center justify-center gap-2 bg-[var(--surface-sunken)]/80 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            <span>连接中…</span>
          </div>
        )}
        <pre
          ref={streamRef}
          data-vaul-no-drag=""
          data-testid="mobile-terminal-stream"
          className="min-h-0 flex-1 overflow-auto overscroll-contain font-mono text-xs leading-5 text-foreground whitespace-pre"
        >
          {output}
        </pre>
      </div>

      {/* Accessory keys + command input bar */}
      <div
        data-vaul-no-drag=""
        className="shrink-0 border-t border-border bg-[var(--surface-floating)] px-3 pt-2 pb-2"
      >
        <div className="mb-2 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
          <button
            type="button"
            disabled={!connected}
            data-testid="mobile-terminal-ctrl-c"
            onClick={() => sendInput("\x03")}
            className="inline-flex h-11 shrink-0 items-center rounded-lg border border-border bg-[var(--surface-paper)] px-3 font-mono text-xs font-semibold text-foreground active:bg-accent disabled:opacity-50"
          >
            Ctrl+C
          </button>
          <button
            type="button"
            disabled={!connected}
            aria-label="上一条历史命令"
            onClick={() => sendInput("\x1b[A")}
            className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border border-border bg-[var(--surface-paper)] px-3.5 text-xs font-medium text-foreground active:bg-accent disabled:opacity-50"
          >
            <ArrowUp aria-hidden="true" className="size-4" />
          </button>
          <button
            type="button"
            disabled={!connected}
            aria-label="下一条历史命令"
            onClick={() => sendInput("\x1b[B")}
            className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border border-border bg-[var(--surface-paper)] px-3.5 text-xs font-medium text-foreground active:bg-accent disabled:opacity-50"
          >
            <ArrowDown aria-hidden="true" className="size-4" />
          </button>
          <button
            type="button"
            disabled={!connected}
            onClick={() => sendInput("\t")}
            className="inline-flex h-11 shrink-0 items-center rounded-lg border border-border bg-[var(--surface-paper)] px-3.5 font-mono text-xs font-medium text-foreground active:bg-accent disabled:opacity-50"
          >
            Tab
          </button>
          <button
            type="button"
            disabled={!connected}
            aria-label="发送回车"
            onClick={() => sendInput("\r")}
            className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border border-border bg-[var(--surface-paper)] px-3.5 text-xs font-medium text-foreground active:bg-accent disabled:opacity-50"
          >
            <CornerDownLeft aria-hidden="true" className="size-4" />
            <span>Enter</span>
          </button>
        </div>

        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            handleSendCommand();
          }}
        >
          <input
            type="text"
            value={command}
            disabled={!connected}
            enterKeyHint="send"
            data-testid="mobile-terminal-input"
            aria-label="终端命令输入"
            placeholder="输入命令后发送…"
            onChange={(e) => setCommand(e.target.value)}
            className="h-11 min-w-0 flex-1 rounded-xl border border-border bg-[var(--surface-sunken)] px-3 font-mono text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft disabled:opacity-50"
          />
          <Button
            type="submit"
            disabled={!connected}
            data-testid="mobile-terminal-send"
            aria-label="发送命令"
            className="mobile-primary size-11 shrink-0 rounded-xl p-0"
          >
            <Send aria-hidden="true" className="size-4" />
          </Button>
        </form>
      </div>
    </div>
  );
}
