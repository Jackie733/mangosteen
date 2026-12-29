import { useCallback, useEffect, useId, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  GitBranch,
  Maximize2,
  Network,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { isMermaidMindmapSyntax } from "../../lib/markdownBlocks.ts";
import { cn } from "../../lib/utils.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { FullscreenArtifactOverlay } from "./inspector/FullscreenArtifactOverlay.tsx";

interface MermaidGlobal {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, definition: string) => Promise<{ svg: string }>;
}

let mermaidPromise: Promise<MermaidGlobal> | null = null;
let lastInitializedTheme: "dark" | "default" | null = null;

function readWindowMermaid(): MermaidGlobal | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { mermaid?: MermaidGlobal }).mermaid;
  return candidate && typeof candidate.render === "function" ? candidate : null;
}

function loadMermaid(): Promise<MermaidGlobal> {
  const existing = readWindowMermaid();
  if (existing) return Promise.resolve(existing);
  if (!mermaidPromise) {
    mermaidPromise = new Promise<MermaidGlobal>((resolve, reject) => {
      if (typeof document === "undefined") {
        reject(new Error("Mermaid requires a browser environment"));
        return;
      }
      const script = document.createElement("script");
      script.src = "/vendor/mermaid.min.js";
      script.async = true;
      script.onload = () => {
        const loaded = readWindowMermaid();
        if (loaded) {
          resolve(loaded);
        } else {
          mermaidPromise = null;
          reject(new Error("Mermaid 加载完成后未注册全局实例"));
        }
      };
      script.onerror = () => {
        mermaidPromise = null;
        reject(new Error("加载 Mermaid 渲染脚本失败"));
      };
      document.head.append(script);
    });
  }
  return mermaidPromise;
}

function DiagramCanvas({
  svgHtml,
  scale,
  pan,
  onPanChange,
  onZoomDelta,
  fullscreen,
}: {
  svgHtml: string;
  scale: number;
  pan: { x: number; y: number };
  onPanChange: (next: { x: number; y: number }) => void;
  onZoomDelta: (delta: number) => void;
  fullscreen?: boolean;
}) {
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    onPanChange({
      x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
      y: dragRef.current.origY + (e.clientY - dragRef.current.startY),
    });
  };

  const handlePointerUp = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    onZoomDelta(e.deltaY < 0 ? 0.15 : -0.15);
  };

  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return (
    <div
      data-vaul-no-drag=""
      className={cn(
        "relative touch-none overflow-hidden bg-background/60 select-none",
        fullscreen ? "min-h-0 flex-1 w-full" : "min-h-[180px] max-h-[460px] w-full",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
    >
      <div
        className="mgs-mermaid-svg flex min-h-full min-w-full items-center justify-center p-4"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
          transformOrigin: "center center",
          transition: dragging || reducedMotion ? "none" : "transform 140ms cubic-bezier(0.23, 1, 0.32, 1)",
        }}
        dangerouslySetInnerHTML={{ __html: svgHtml }}
      />
    </div>
  );
}

export function MermaidDiagram({
  code,
  streaming = false,
}: {
  code: string;
  streaming?: boolean;
}) {
  const theme = useUiStore((s) => s.resolvedTheme);
  const uniqueId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const renderCounterRef = useRef(0);
  const lastRenderedKeyRef = useRef<string | null>(null);
  const [svgHtml, setSvgHtml] = useState<string>("");
  const [rendering, setRendering] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);

  const isMindmap = isMermaidMindmapSyntax(code);

  useEffect(() => {
    const trimmed = code.trim();
    if (!trimmed) {
      lastRenderedKeyRef.current = null;
      setSvgHtml("");
      setRendering(false);
      return;
    }

    const renderKey = `${theme}::${trimmed}`;
    if (lastRenderedKeyRef.current === renderKey) {
      return;
    }

    let cancelled = false;
    const delay = streaming ? 260 : 0;
    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      setRendering(true);
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
        const targetTheme = theme === "dark" ? "dark" : "default";
        if (lastInitializedTheme !== targetTheme) {
          const isDark = targetTheme === "dark";
          mermaid.initialize({
            startOnLoad: false,
            theme: "base",
            themeVariables: isDark
              ? {
                  darkMode: true,
                  background: "#101014",
                  primaryColor: "#1b1b22",
                  primaryTextColor: "#f4f4f5",
                  primaryBorderColor: "#df86cc",
                  lineColor: "#f4f4f5",
                  secondaryColor: "#1b1b22",
                  tertiaryColor: "#101014",
                  textColor: "#f4f4f5",
                  mainBkg: "#1b1b22",
                  nodeBorder: "#df86cc",
                  clusterBkg: "#101014",
                  clusterBorder: "#f4f4f5",
                  errorBkgColor: "#f87171",
                  errorTextColor: "#101014",
                }
              : {
                  darkMode: false,
                  background: "#ffffff",
                  primaryColor: "#f5f5f7",
                  primaryTextColor: "#18181b",
                  primaryBorderColor: "#7a2264",
                  lineColor: "#18181b",
                  secondaryColor: "#f5f5f7",
                  tertiaryColor: "#ffffff",
                  textColor: "#18181b",
                  mainBkg: "#f5f5f7",
                  nodeBorder: "#7a2264",
                  clusterBkg: "#ffffff",
                  clusterBorder: "#18181b",
                  errorBkgColor: "#dc2626",
                  errorTextColor: "#ffffff",
                },
            securityLevel: "strict",
            suppressErrorRendering: true,
            fontFamily: "var(--sans)",
          });
          lastInitializedTheme = targetTheme;
        }
        renderCounterRef.current += 1;
        const id = `mgs-mmd-${uniqueId}-${renderCounterRef.current}`;
        const result = await mermaid.render(id, trimmed);
        if (!cancelled) {
          lastRenderedKeyRef.current = renderKey;
          setSvgHtml(result.svg);
          setRenderError(null);
          setRendering(false);
        }
      } catch (err) {
        if (!cancelled) {
          setRendering(false);
          if (!streaming) {
            setRenderError(err instanceof Error ? err.message : "图表语法解析失败");
          }
        }
      }
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, streaming, theme, uniqueId]);

  const adjustZoom = useCallback((delta: number) => {
    setScale((prev) => Math.max(0.45, Math.min(2.4, Number((prev + delta).toFixed(2)))));
  }, []);

  const resetView = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownloadSvg = () => {
    if (!svgHtml) return;
    const blob = new Blob([svgHtml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = isMindmap ? "mindmap.svg" : "diagram.svg";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const showDiagram = viewMode === "diagram" && Boolean(svgHtml) && !renderError;

  return (
    <div data-testid="markdown-mermaid" className="console-msg-codeblock">
      <div className="console-msg-code-head flex-wrap">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
          {isMindmap ? (
            <Network aria-hidden="true" className="size-3.5 text-brand" />
          ) : (
            <GitBranch aria-hidden="true" className="size-3.5 text-brand" />
          )}
          <span>{isMindmap ? "思维导图" : "Mermaid"}</span>
          {rendering && <Spinner className="size-3 text-muted-foreground" />}
        </span>
        <div className="flex items-center gap-1">
          {showDiagram && (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="缩小"
                aria-label="缩小图表"
                onClick={() => adjustZoom(-0.15)}
              >
                <ZoomOut aria-hidden="true" className="size-3.5" />
              </Button>
              <span className="min-w-[3.2ch] text-center font-mono text-xs text-muted-foreground tabular-nums">
                {Math.round(scale * 100)}%
              </span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="放大"
                aria-label="放大图表"
                onClick={() => adjustZoom(0.15)}
              >
                <ZoomIn aria-hidden="true" className="size-3.5" />
              </Button>
              {(scale !== 1 || pan.x !== 0 || pan.y !== 0) && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title="重置视图"
                  aria-label="重置视图"
                  onClick={resetView}
                >
                  <RotateCcw aria-hidden="true" className="size-3" />
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="下载 SVG"
                aria-label="下载 SVG"
                onClick={handleDownloadSvg}
              >
                <Download aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="全屏查看"
                aria-label="全屏查看图表"
                onClick={() => setFullscreen(true)}
              >
                <Maximize2 aria-hidden="true" className="size-3" />
              </Button>
            </>
          )}
          {svgHtml && !renderError && (
            <Button
              type="button"
              size="xs"
              variant={viewMode === "source" ? "secondary" : "ghost"}
              aria-pressed={viewMode === "source"}
              className="h-6 px-2 text-xs"
              onClick={() => setViewMode((v) => (v === "diagram" ? "source" : "diagram"))}
            >
              <Code2 aria-hidden="true" className="size-3" />
              <span>{viewMode === "diagram" ? "源码" : "图表"}</span>
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={copied ? "已复制" : "复制源码"}
            title={copied ? "已复制" : "复制源码"}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      </div>

      {showDiagram ? (
        <DiagramCanvas
          svgHtml={svgHtml}
          scale={scale}
          pan={pan}
          onPanChange={setPan}
          onZoomDelta={adjustZoom}
        />
      ) : (
        <div>
          {renderError && (
            <div className="border-b border-border bg-[var(--status-warning-soft)] px-3 py-2 text-xs text-[var(--status-warning-text)]">
              渲染失败
            </div>
          )}
          <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
            <pre className="console-msg-code">
              <code>{code}</code>
            </pre>
          </ScrollArea>
        </div>
      )}

      <FullscreenArtifactOverlay
        open={fullscreen}
        onClose={() => setFullscreen(false)}
        title={isMindmap ? "思维导图" : "Mermaid"}
        icon={
          isMindmap ? (
            <Network aria-hidden="true" className="size-4 text-brand" />
          ) : (
            <GitBranch aria-hidden="true" className="size-4 text-brand" />
          )
        }
        scrollFade={false}
        testId="mermaid-fullscreen-overlay"
      >
        {svgHtml && (
          <DiagramCanvas
            svgHtml={svgHtml}
            scale={scale}
            pan={pan}
            onPanChange={setPan}
            onZoomDelta={adjustZoom}
            fullscreen
          />
        )}
      </FullscreenArtifactOverlay>
    </div>
  );
}
