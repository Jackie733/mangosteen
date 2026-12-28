import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AppWindow,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Maximize2,
  Monitor,
  PanelRightOpen,
  Play,
  RotateCcw,
  SendHorizontal,
  Smartphone,
  Wrench,
  X,
} from "lucide-react";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  buildSandboxedShellDoc,
  createSandboxInstanceToken,
  detectSandboxVendorNeeds,
  extractHtmlDocumentTitle,
  parseSandboxBridgeMessage,
  SANDBOX_DEFAULT_HEIGHT,
  SANDBOX_MAX_HEIGHT,
  SANDBOX_MIN_HEIGHT,
} from "../../lib/htmlSandbox.ts";
import { usePersistedBlockState } from "../../lib/markdownBlockState.ts";
import { cn } from "../../lib/utils.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useWidgetActions } from "./WidgetActionContext.tsx";

const MAX_ACTIVE_SANDBOX_IFRAMES = 4;

let cachedLocalChartJsPromise: Promise<string | null> | null = null;
function loadLocalVendorChartJs(): Promise<string | null> {
  if (!cachedLocalChartJsPromise) {
    cachedLocalChartJsPromise = fetch("/vendor/chart.umd.min.js")
      .then((res) => (res.ok ? res.text() : null))
      .catch(() => null);
  }
  return cachedLocalChartJsPromise;
}

type SlotListener = () => void;
const activeSlotOrder: string[] = [];
const pinnedSlots = new Set<string>();
const slotListeners = new Set<SlotListener>();

function notifySlotListeners(): void {
  for (const listener of slotListeners) {
    listener();
  }
}

function claimSandboxSlot(slotId: string, pinned = false): void {
  if (pinned) pinnedSlots.add(slotId);
  const existingIdx = activeSlotOrder.indexOf(slotId);
  if (existingIdx >= 0) {
    activeSlotOrder.splice(existingIdx, 1);
  }
  activeSlotOrder.push(slotId);

  while (activeSlotOrder.length > MAX_ACTIVE_SANDBOX_IFRAMES) {
    const evictIdx = activeSlotOrder.findIndex((id) => !pinnedSlots.has(id));
    if (evictIdx < 0) break;
    activeSlotOrder.splice(evictIdx, 1);
  }
  notifySlotListeners();
}

function releaseSandboxSlot(slotId: string): void {
  pinnedSlots.delete(slotId);
  const idx = activeSlotOrder.indexOf(slotId);
  if (idx >= 0) {
    activeSlotOrder.splice(idx, 1);
    notifySlotListeners();
  }
}

function isSandboxSlotActive(slotId: string): boolean {
  return activeSlotOrder.includes(slotId);
}

function useSandboxActiveSlot(slotId: string, wantsActive: boolean, pinned: boolean): {
  isActive: boolean;
  activate: () => void;
} {
  const [active, setActive] = useState<boolean>(() => wantsActive);

  useEffect(() => {
    const sync = () => setActive(isSandboxSlotActive(slotId));
    slotListeners.add(sync);
    if (wantsActive) {
      claimSandboxSlot(slotId, pinned);
      setActive(isSandboxSlotActive(slotId));
    } else {
      releaseSandboxSlot(slotId);
      setActive(false);
    }
    return () => {
      slotListeners.delete(sync);
      releaseSandboxSlot(slotId);
    };
  }, [slotId, wantsActive, pinned]);

  const activate = useCallback(() => {
    claimSandboxSlot(slotId, pinned);
  }, [slotId, pinned]);

  return { isActive: active, activate };
}

type ViewportPreset = "auto" | "mobile";

export interface HtmlSandboxPreviewProps {
  code: string;
  title?: string;
  filePath?: string;
  streaming?: boolean;
  defaultMode?: "preview" | "source";
  stateKey?: string | null;
  maxPreviewHeight?: number;
  onOpenInRightPanel?: () => void;
  /** Render inside a tighter container such as RightPanel's ScratchFilesTab (hides outer card border). */
  embedded?: boolean;
}

export function HtmlSandboxPreview({
  code,
  title,
  filePath,
  streaming = false,
  defaultMode = "preview",
  stateKey = null,
  maxPreviewHeight = 520,
  onOpenInRightPanel,
  embedded = false,
}: HtmlSandboxPreviewProps) {
  const resolvedTheme = useUiStore((s) => s.resolvedTheme);
  const widgetActions = useWidgetActions();
  const slotId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fullscreenIframeRef = useRef<HTMLIFrameElement | null>(null);
  const instanceTokenRef = useRef<string | null>(null);
  if (!instanceTokenRef.current) {
    instanceTokenRef.current = createSandboxInstanceToken();
  }
  const instanceToken = instanceTokenRef.current;

  // Capture initial theme for srcDoc so live theme switches update via postMessage without reloading iframe state.
  const initialThemeRef = useRef<"light" | "dark">(resolvedTheme === "dark" ? "dark" : "light");

  const [viewMode, setViewMode] = usePersistedBlockState<"preview" | "source">(
    stateKey ? `${stateKey}:html:mode` : null,
    defaultMode,
  );
  const [viewport, setViewport] = usePersistedBlockState<ViewportPreset>(
    stateKey ? `${stateKey}:html:viewport` : null,
    "auto",
  );
  const [showStreamingSource, setShowStreamingSource] = useState(false);
  const [iframeHeight, setIframeHeight] = useState<number>(SANDBOX_DEFAULT_HEIGHT);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [inViewport, setInViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );
  const [runtimeError, setRuntimeError] = useState<{ message: string; line?: number } | null>(null);
  const [suggestedDraft, setSuggestedDraft] = useState<{ text: string; label?: string } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Track both viewport entry and exit so offscreen prototypes release active slots to visible ones.
  // Re-attach when `streaming` flips because the streaming skeleton and preview card render distinct root nodes.
  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setInViewport(Boolean(entry.isIntersecting));
        }
      },
      { rootMargin: "300px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [streaming]);

  const wantsActive = !streaming && viewMode === "preview" && (inViewport || fullscreen);
  const { isActive: slotActive, activate: activateSlot } = useSandboxActiveSlot(
    slotId,
    wantsActive,
    fullscreen,
  );

  const needsChartJs = useMemo(() => !streaming && detectSandboxVendorNeeds(code).needsChartJs, [code, streaming]);
  // `undefined` = loading Chart.js bundle; `string` = loaded; `null` = unavailable/not needed.
  const [vendorChartJs, setVendorChartJs] = useState<string | null | undefined>(() => (needsChartJs ? undefined : null));

  useEffect(() => {
    if (!needsChartJs) {
      setVendorChartJs(null);
      return;
    }
    let cancelled = false;
    setVendorChartJs(undefined);
    void loadLocalVendorChartJs().then((bundle) => {
      if (!cancelled) setVendorChartJs(bundle ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [needsChartJs]);

  // Reset transient error/draft state whenever source HTML changes, Chart.js arrives, or user reloads.
  useEffect(() => {
    setRuntimeError(null);
    setSuggestedDraft(null);
  }, [code, reloadSeq, vendorChartJs]);

  const vendorChartJsLoading = needsChartJs && vendorChartJs === undefined;

  const srcDoc = useMemo(() => {
    if (streaming || vendorChartJsLoading) return "";
    return buildSandboxedShellDoc(code, {
      token: instanceToken,
      theme: initialThemeRef.current,
      ...(vendorChartJs ? { vendorChartJs } : {}),
    });
  }, [code, instanceToken, streaming, vendorChartJs, vendorChartJsLoading]);

  const syncThemeToWindow = useCallback(
    (win: Window | null | undefined) => {
      if (!win) return;
      const theme = resolvedTheme === "dark" ? "dark" : "light";
      try {
        win.postMessage({ type: "mgs:theme", token: instanceToken, theme }, "*");
      } catch {
        // Ignore detached iframe windows.
      }
    },
    [resolvedTheme, instanceToken],
  );

  // Sync theme changes into running sandbox iframes without remounting or losing local state.
  useEffect(() => {
    initialThemeRef.current = resolvedTheme === "dark" ? "dark" : "light";
    syncThemeToWindow(iframeRef.current?.contentWindow);
    syncThemeToWindow(fullscreenIframeRef.current?.contentWindow);
  }, [resolvedTheme, syncThemeToWindow]);

  // Listen to authenticated bridge messages from this sandbox instance only.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const inlineWin = iframeRef.current?.contentWindow ?? null;
      const fsWin = fullscreenIframeRef.current?.contentWindow ?? null;
      const isInlineSource = Boolean(inlineWin && event.source === inlineWin);
      const isFullscreenSource = Boolean(fsWin && event.source === fsWin);
      if (!isInlineSource && !isFullscreenSource) {
        return;
      }
      const parsed = parseSandboxBridgeMessage(event.data, instanceToken);
      if (!parsed) return;
      if (parsed.type === "mgs:resize") {
        // Keep fullscreen viewport measurements from resizing the inline conversation card.
        if (isInlineSource) {
          setIframeHeight(parsed.height);
        }
      } else if (parsed.type === "mgs:error") {
        setRuntimeError({ message: parsed.message, line: parsed.line });
      } else if (parsed.type === "mgs:suggest_draft") {
        setSuggestedDraft({ text: parsed.text, label: parsed.label });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [instanceToken]);

  const displayTitle = useMemo(
    () => title || extractHtmlDocumentTitle(code) || (filePath ? filePath.split("/").pop() : null) || "交互原型",
    [title, code, filePath],
  );
  const lineCount = useMemo(() => (code ? code.split("\n").length : 0), [code]);
  const clampedHeight = Math.max(
    SANDBOX_MIN_HEIGHT,
    Math.min(maxPreviewHeight, Math.min(SANDBOX_MAX_HEIGHT, iframeHeight)),
  );

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownload = () => {
    const blob = new Blob([code], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const baseName = filePath
      ? filePath.split("/").pop() ?? "prototype.html"
      : `${displayTitle.replace(/[^\w\u4e00-\u9fff.-]+/g, "_").slice(0, 40) || "prototype"}.html`;
    a.href = url;
    a.download = /\.html?$/i.test(baseName) ? baseName : `${baseName}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAskFixError = () => {
    if (!runtimeError || !widgetActions) return;
    const sourceDesc = filePath ? `交互原型文件 \`${filePath}\`` : `交互原型「${displayTitle}」`;
    const lineInfo = runtimeError.line ? `（第 ${runtimeError.line} 行）` : "";
    widgetActions.fillComposer(
      `请修复${sourceDesc}在沙箱预览中的运行时错误${lineInfo}：\`${runtimeError.message}\``,
      { mode: "append", toast: "已将原型报错填入输入框" },
    );
  };

  const handleApplySuggestedDraft = () => {
    if (!suggestedDraft || !widgetActions) return;
    widgetActions.fillComposer(suggestedDraft.text, {
      mode: "append",
      toast: "已将原型建议内容填入输入框",
    });
    setSuggestedDraft(null);
  };

  // Streaming unclosed fence skeleton: fixed height prevents layout jump & iframe churn.
  if (streaming) {
    return (
      <div
        ref={containerRef}
        data-testid="html-sandbox-streaming"
        className={cn(!embedded && "console-msg-codeblock")}
      >
        <div className="console-msg-code-head flex-wrap">
          <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
            <Spinner className="size-3.5 text-brand" />
            <span className="truncate text-foreground">正在生成交互原型…</span>
            {lineCount > 0 && (
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {lineCount} 行
              </span>
            )}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => setShowStreamingSource((v) => !v)}
          >
            {showStreamingSource ? (
              <>
                <ChevronUp aria-hidden="true" className="size-3" />
                <span>隐藏源码</span>
              </>
            ) : (
              <>
                <ChevronDown aria-hidden="true" className="size-3" />
                <span>实时源码</span>
              </>
            )}
          </Button>
        </div>
        {showStreamingSource ? (
          <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
            <pre className="console-msg-code">
              <code>{code}</code>
            </pre>
          </ScrollArea>
        ) : (
          <div className="flex min-h-[200px] flex-col items-center justify-center gap-2 bg-background/60 px-4 py-8 text-center text-xs text-muted-foreground">
            <AppWindow aria-hidden="true" className="size-5 text-brand/70" />
            <span>原型代码生成完成后将自动在安全沙箱中渲染预览</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-testid="markdown-html-sandbox"
      data-file-path={filePath}
      className={cn(!embedded && "console-msg-codeblock", embedded && "overflow-hidden rounded-lg border border-border bg-surface")}
    >
      <div className="console-msg-code-head flex-wrap">
        <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <AppWindow aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
          <span className="truncate text-foreground" title={displayTitle}>
            {embedded ? "沙箱交互预览" : displayTitle}
          </span>
          {!embedded && filePath && filePath !== displayTitle && (
            <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline" title={filePath}>
              {filePath}
            </span>
          )}
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {lineCount} 行
          </span>
        </span>

        <div className="flex flex-wrap items-center gap-1">
          {viewMode === "preview" && (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant={viewport === "auto" ? "secondary" : "ghost"}
                title="自适应宽度"
                aria-label="自适应宽度"
                aria-pressed={viewport === "auto"}
                onClick={() => setViewport("auto")}
              >
                <Monitor aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant={viewport === "mobile" ? "secondary" : "ghost"}
                title="移动端宽度 (390px)"
                aria-label="移动端宽度"
                aria-pressed={viewport === "mobile"}
                onClick={() => setViewport("mobile")}
              >
                <Smartphone aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="重置原型状态"
                aria-label="重置原型状态"
                onClick={() => {
                  activateSlot();
                  setReloadSeq((n) => n + 1);
                }}
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
              </Button>
            </>
          )}

          {onOpenInRightPanel && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-xs"
              data-testid="html-sandbox-open-right-btn"
              title="在右侧文件栏查看"
              onClick={onOpenInRightPanel}
            >
              <PanelRightOpen aria-hidden="true" className="size-3" />
              <span>右栏查看</span>
            </Button>
          )}

          {!embedded && (
            <SegmentedControl size="sm" role="group" aria-label="原型视图模式" className="p-0.5">
              <SegmentedControlItem
                aria-pressed={viewMode === "preview"}
                data-testid="html-sandbox-tab-preview"
                data-checked={viewMode === "preview" ? "" : undefined}
                onClick={() => {
                  setViewMode("preview");
                  activateSlot();
                }}
                className="h-5 px-2 text-xs"
              >
                预览
              </SegmentedControlItem>
              <SegmentedControlItem
                aria-pressed={viewMode === "source"}
                data-testid="html-sandbox-tab-source"
                data-checked={viewMode === "source" ? "" : undefined}
                onClick={() => setViewMode("source")}
                className="h-5 px-2 text-xs"
              >
                源码
              </SegmentedControlItem>
            </SegmentedControl>
          )}

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title="全屏交互预览"
            aria-label="全屏交互预览"
            data-testid="html-sandbox-fullscreen-btn"
            onClick={() => setFullscreen(true)}
          >
            <Maximize2 aria-hidden="true" className="size-3.5" />
          </Button>
          {!embedded && (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="下载 HTML"
                aria-label="下载 HTML"
                onClick={handleDownload}
              >
                <Download aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title={copied ? "已复制" : "复制 HTML 源码"}
                aria-label={copied ? "已复制" : "复制 HTML 源码"}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
                ) : (
                  <Copy aria-hidden="true" className="size-3.5" />
                )}
              </Button>
            </>
          )}
        </div>
      </div>

      {runtimeError && (
        <div
          role="alert"
          data-testid="html-sandbox-error-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate font-mono" title={runtimeError.message}>
              原型脚本错误{runtimeError.line ? ` (L${runtimeError.line})` : ""}：{runtimeError.message}
            </span>
          </span>
          {widgetActions && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="html-sandbox-fix-error-btn"
              onClick={handleAskFixError}
            >
              <Wrench aria-hidden="true" className="size-3" />
              <span>填入修复指令</span>
            </Button>
          )}
        </div>
      )}

      {viewMode === "preview" ? (
        slotActive ? (
          vendorChartJsLoading ? (
            <div
              data-testid="html-sandbox-loading"
              className="flex min-h-[160px] items-center justify-center bg-background/70 px-4 py-6 text-xs text-muted-foreground"
            >
              正在加载图表运行时…
            </div>
          ) : (
            <div
              className={cn(
                "flex w-full justify-center bg-background/70",
                viewport === "mobile" && "bg-muted/30 p-3",
              )}
            >
              <iframe
                key={`${instanceToken}-${reloadSeq}`}
                ref={iframeRef}
                title={displayTitle}
                data-testid="html-sandbox-iframe"
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                loading="lazy"
                srcDoc={srcDoc}
                onLoad={(e) => syncThemeToWindow(e.currentTarget.contentWindow)}
                style={{
                  height: `${clampedHeight}px`,
                  width: viewport === "mobile" ? "390px" : "100%",
                }}
                className={cn(
                  "block max-w-full border-0 bg-background transition-[width] duration-150",
                  viewport === "mobile" && "rounded-lg border border-border shadow-sm",
                )}
              />
            </div>
          )
        ) : (
          <div
            data-testid="html-sandbox-sleeping"
            className="flex min-h-[160px] flex-col items-center justify-center gap-2 bg-background/60 px-4 py-6 text-center text-xs text-muted-foreground"
          >
            <span>该历史原型已休眠以节省页面性能</span>
            <Button type="button" size="xs" variant="outline" onClick={activateSlot}>
              <Play aria-hidden="true" className="size-3" />
              <span>点击激活交互预览</span>
            </Button>
          </div>
        )
      ) : (
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      )}

      {suggestedDraft && widgetActions && (
        <div
          role="status"
          data-testid="html-sandbox-draft-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={suggestedDraft.text}>
            <span className="font-medium text-foreground">
              {suggestedDraft.label ? `${suggestedDraft.label}：` : "原型建议输入："}
            </span>
            <span>{suggestedDraft.text}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="html-sandbox-apply-draft-btn"
              onClick={handleApplySuggestedDraft}
            >
              <SendHorizontal aria-hidden="true" className="size-3" />
              <span>填入输入框</span>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭建议"
              onClick={() => setSuggestedDraft(null)}
            >
              <X aria-hidden="true" className="size-3" />
            </Button>
          </div>
        </div>
      )}

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogPopup className="max-w-6xl overflow-hidden p-0">
          <DialogHeader className="border-b border-border px-4 py-3">
            <DialogTitle className="flex items-center justify-between gap-2 text-base font-semibold">
              <span className="inline-flex min-w-0 items-center gap-2">
                <AppWindow aria-hidden="true" className="size-4 shrink-0 text-brand" />
                <span className="truncate">{displayTitle}</span>
              </span>
              <span className="me-8 flex items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant={viewport === "auto" ? "secondary" : "ghost"}
                  title="自适应宽度"
                  aria-label="自适应宽度"
                  aria-pressed={viewport === "auto"}
                  onClick={() => setViewport("auto")}
                >
                  <Monitor aria-hidden="true" className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant={viewport === "mobile" ? "secondary" : "ghost"}
                  title="移动端宽度 (390px)"
                  aria-label="移动端宽度"
                  aria-pressed={viewport === "mobile"}
                  onClick={() => setViewport("mobile")}
                >
                  <Smartphone aria-hidden="true" className="size-3.5" />
                </Button>
              </span>
            </DialogTitle>
          </DialogHeader>
          <div
            className={cn(
              "flex h-[78vh] w-full justify-center bg-background",
              viewport === "mobile" && "bg-muted/30 p-4",
            )}
          >
            {vendorChartJsLoading ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                正在加载图表运行时…
              </div>
            ) : (
              <iframe
                key={`${instanceToken}-fs-${reloadSeq}`}
                ref={fullscreenIframeRef}
                title={`${displayTitle} (全屏)`}
                data-testid="html-sandbox-fullscreen-iframe"
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={srcDoc}
                onLoad={(e) => syncThemeToWindow(e.currentTarget.contentWindow)}
                style={{ width: viewport === "mobile" ? "390px" : "100%" }}
                className={cn(
                  "block h-full max-w-full border-0 bg-background",
                  viewport === "mobile" && "rounded-lg border border-border shadow-sm",
                )}
              />
            )}
          </div>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
