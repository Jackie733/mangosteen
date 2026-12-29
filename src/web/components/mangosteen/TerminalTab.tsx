import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCw, Square, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { api, type TerminalSessionInfo } from "../../api.ts";
import { LOCAL_NODE_ID, resolveNodeIdForProject } from "../../lib/nodeScope.ts";
import { resolveWsUrl } from "../../lib/runtimeTransport.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Spinner } from "../ui/spinner.tsx";

function ensureXtermStylesheet(): void {
  if (typeof document === "undefined") return;
  if (document.querySelector('link[data-mgs-xterm-css="1"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/xterm.css";
  link.setAttribute("data-mgs-xterm-css", "1");
  document.head.appendChild(link);
}

/** Harmonized Mangosteen neutral + plum terminal palette with legible 16-color ANSI tokens. */
function buildXtermTheme(theme: "light" | "dark") {
  if (theme === "dark") {
    return {
      background: "#101014",
      foreground: "#f4f4f5",
      cursor: "#df86cc",
      cursorAccent: "#101014",
      selectionBackground: "rgba(223, 134, 204, 0.24)",
      black: "#27272a",
      red: "#f87171",
      green: "#34d399",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#df86cc",
      cyan: "#2dd4bf",
      white: "#e4e4e7",
      brightBlack: "#71717a",
      brightRed: "#fca5a5",
      brightGreen: "#6ee7b7",
      brightYellow: "#fcd34d",
      brightBlue: "#93c5fd",
      brightMagenta: "#e8a8da",
      brightCyan: "#5eead4",
      brightWhite: "#fafafa",
    };
  }
  return {
    background: "#f5f5f7",
    foreground: "#18181b",
    cursor: "#7a2264",
    cursorAccent: "#ffffff",
    selectionBackground: "rgba(122, 34, 100, 0.16)",
    black: "#18181b",
    red: "#dc2626",
    green: "#15803d",
    yellow: "#b45309",
    blue: "#0369a1",
    magenta: "#7a2264",
    cyan: "#0f766e",
    white: "#52525b",
    brightBlack: "#71717a",
    brightRed: "#ef4444",
    brightGreen: "#16a34a",
    brightYellow: "#d97706",
    brightBlue: "#0284c7",
    brightMagenta: "#9d3383",
    brightCyan: "#0d9488",
    brightWhite: "#18181b",
  };
}

export default function TerminalTab({
  projectId,
  taskId,
}: {
  projectId: string | null;
  taskId: string;
}) {
  const theme = useUiStore((s) => s.resolvedTheme);
  const showToast = useUiStore((s) => s.showToast);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  const [session, setSession] = useState<TerminalSessionInfo | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [status, setStatus] = useState<"running" | "exited">("running");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [bootNonce, setBootNonce] = useState(0);

  const sendJson = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  // Inject xterm CSS lazily once on first mount
  useEffect(() => {
    ensureXtermStylesheet();
  }, []);

  // Sync xterm theme when user switches light/dark mode
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = buildXtermTheme(theme);
    }
  }, [theme]);

  // Mount xterm + create/attach persistent PTY session
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    setConnecting(true);
    setConnected(false);
    setErrorMsg(null);

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.38,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      theme: buildXtermTheme(useUiStore.getState().resolvedTheme),
      scrollback: 3000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    try {
      fitAddon.fit();
    } catch {
      // Container might still be measuring on initial paint
    }
    termRef.current = term;
    fitRef.current = fitAddon;

    const dataDisp = term.onData((data) => {
      sendJson({ type: "input", data });
    });

    const resizeObserver = new ResizeObserver(() => {
      if (disposed) return;
      try {
        fitAddon.fit();
        if (term.cols > 0 && term.rows > 0) {
          sendJson({ type: "resize", cols: term.cols, rows: term.rows });
        }
      } catch {
        // Ignore transient resize errors while collapsed
      }
    });
    resizeObserver.observe(container);

    const attach = async () => {
      try {
        const res = await api.createTaskTerminal(
          taskId,
          {
            cols: Math.max(20, term.cols || 100),
            rows: Math.max(8, term.rows || 30),
            reuseExisting: bootNonce === 0,
          },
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
          try {
            fitAddon.fit();
            ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          } catch {
            // ignore
          }
          term.focus();
        };

        ws.onmessage = (ev) => {
          if (disposed) return;
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.type === "replay") {
              term.reset();
              if (typeof msg.data === "string" && msg.data.length > 0) {
                term.write(msg.data);
              }
              if (msg.status === "exited") {
                setStatus("exited");
                setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : null);
              } else {
                setStatus("running");
              }
            } else if (msg.type === "output" && typeof msg.data === "string") {
              term.write(msg.data);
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
          setErrorMsg(err instanceof Error ? err.message : "启动终端失败");
        }
      }
    };

    void attach();

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      dataDisp.dispose();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [bootNonce, projectId, sendJson, showToast, taskId]);

  const handleRestart = async () => {
    const prevId = sessionIdRef.current;
    if (prevId) {
      await api.closeTaskTerminal(taskId, prevId, projectId).catch(() => {});
      sessionIdRef.current = null;
    }
    setBootNonce((n) => n + 1);
  };

  const handleClose = async () => {
    const prevId = sessionIdRef.current;
    if (!prevId) return;
    try {
      await api.closeTaskTerminal(taskId, prevId, projectId);
      sessionIdRef.current = null;
      setStatus("exited");
      setConnected(false);
      showToast("已关闭终端会话", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "关闭终端失败", "error");
    }
  };

  const cwdLabel = session?.cwd
    ? session.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
    : "";

  const statusBadgeVariant = connecting
    ? "info"
    : status === "running" && connected
      ? "success"
      : status === "exited"
        ? "secondary"
        : "warning";

  return (
    <div
      data-testid="terminal-tab-pane"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-4 py-1 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge
            size="sm"
            variant={statusBadgeVariant}
            data-testid="terminal-status-badge"
            className="tabular-nums"
          >
            {connecting
              ? "连接中"
              : status === "exited"
                ? `已退出${exitCode !== null ? ` (${exitCode})` : ""}`
                : connected
                  ? "运行中"
                  : "已断开"}
          </Badge>
          {cwdLabel && (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={session?.cwd}>
              {cwdLabel}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="清屏"
            title="清屏"
            onClick={() => termRef.current?.clear()}
          >
            <Trash2 aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="重启新终端"
            title="重启新终端"
            data-testid="terminal-restart-btn"
            onClick={() => void handleRestart()}
          >
            <RotateCw aria-hidden="true" />
          </Button>
          {status === "running" && session && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="停止终端进程"
              title="停止终端进程"
              data-testid="terminal-close-btn"
              onClick={() => void handleClose()}
            >
              <Square aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {errorMsg ? (
        <div className="p-4">
          <Alert variant="error" data-testid="terminal-error-alert">
            <AlertTitle>无法打开终端</AlertTitle>
            <AlertDescription>{errorMsg}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => void handleRestart()}>
                重试
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : (
        <div
          data-vaul-no-drag=""
          className="relative min-h-0 flex-1 overflow-hidden px-4 py-2"
          style={{ background: buildXtermTheme(theme).background }}
        >
          {connecting && (
            <div className="pointer-events-none absolute inset-0 z-[var(--z-panel)] flex items-center justify-center gap-2 bg-background/50 text-xs text-muted-foreground backdrop-blur-[1px]">
              <Spinner className="size-3.5" />
              <span>正在启动终端…</span>
            </div>
          )}
          <div
            ref={containerRef}
            data-testid="terminal-xterm-host"
            className="h-full w-full overflow-hidden"
          />
        </div>
      )}
    </div>
  );
}
