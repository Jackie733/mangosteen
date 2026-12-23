import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  Maximize2,
  Minimize2,
  Network,
  RotateCcw,
  UnfoldHorizontal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { parseMindMapTree, type MindMapNode } from "../../lib/markdownBlocks.ts";
import { usePersistedBlockState } from "../../lib/markdownBlockState.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

const BRANCH_COLORS = [
  "#7a2264", // Mangosteen plum
  "#1d4ed8", // Slate cobalt
  "#15803d", // Forest green
  "#b45309", // Warm ochre
  "#0f766e", // Muted teal
  "#6d28d9", // Deep violet
];

const DARK_BRANCH_COLORS = [
  "#d87cc4",
  "#93c5fd",
  "#34d399",
  "#fbbf24",
  "#5eead4",
  "#c4b5fd",
];

interface LayoutNode {
  node: MindMapNode;
  x: number;
  y: number;
  width: number;
  height: number;
  branchColorIndex: number;
  collapsed: boolean;
  hiddenDescendantCount: number;
  parent?: LayoutNode;
}

function estimateTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1.04 : 0.62;
  }
  return Math.ceil(units * fontSize);
}

function wrapLabel(label: string, maxChars = 24): string[] {
  const clean = label.trim();
  if (!clean) return [""];
  const lines: string[] = [];
  let cur = "";
  let curWidth = 0;
  for (const ch of clean) {
    const w = /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1.8 : 1;
    if (curWidth + w > maxChars && cur.length > 0) {
      lines.push(cur.trim());
      cur = ch;
      curWidth = w;
      if (lines.length >= 2) {
        break;
      }
    } else {
      cur += ch;
      curWidth += w;
    }
  }
  if (cur.trim()) {
    if (lines.length >= 2) {
      lines[1] = `${lines[1]!.slice(0, -1)}…`;
    } else {
      lines.push(cur.trim());
    }
  }
  return lines.length > 0 ? lines : [clean];
}

function countDescendants(node: MindMapNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countDescendants(child);
  }
  return total;
}

function computeMindMapLayout(
  root: MindMapNode,
  collapsedIds: ReadonlySet<string>,
): { nodes: LayoutNode[]; width: number; height: number } {
  const H_GAP = 46;
  const V_GAP = 14;
  const PADDING_X = 28;
  const PADDING_Y = 24;

  const measureBox = (node: MindMapNode) => {
    const isRoot = node.depth === 0;
    const fontSize = isRoot ? 13.5 : node.depth === 1 ? 12.5 : 12;
    const lines = wrapLabel(node.label, isRoot ? 20 : 26);
    const maxLineW = Math.max(...lines.map((l) => estimateTextWidth(l, fontSize)));
    const padX = isRoot ? 28 : 22;
    const padY = isRoot ? 16 : 12;
    const width = Math.max(isRoot ? 92 : 70, Math.min(260, maxLineW + padX));
    const height = lines.length * (fontSize + 5) + padY;
    return { width, height };
  };

  interface MeasuredSubtree {
    node: MindMapNode;
    width: number;
    height: number;
    subtreeHeight: number;
    branchColorIndex: number;
    collapsed: boolean;
    hiddenDescendantCount: number;
    children: MeasuredSubtree[];
  }

  const measure = (node: MindMapNode, branchColorIndex: number): MeasuredSubtree => {
    const { width, height } = measureBox(node);
    const collapsed = node.children.length > 0 && collapsedIds.has(node.id);
    const visibleChildren = collapsed
      ? []
      : node.children.map((child, i) =>
          measure(child, node.depth === 0 ? i % BRANCH_COLORS.length : branchColorIndex),
        );
    const childrenHeight =
      visibleChildren.length === 0
        ? 0
        : visibleChildren.reduce((acc, c) => acc + c.subtreeHeight, 0) +
          (visibleChildren.length - 1) * V_GAP;
    return {
      node,
      width,
      height,
      subtreeHeight: Math.max(height, childrenHeight),
      branchColorIndex,
      collapsed,
      hiddenDescendantCount: collapsed ? countDescendants(node) : 0,
      children: visibleChildren,
    };
  };

  const tree = measure(root, 0);
  const nodes: LayoutNode[] = [];
  let maxX = 0;
  let maxY = 0;

  const place = (sub: MeasuredSubtree, x: number, topY: number, parent?: LayoutNode) => {
    const y = topY + (sub.subtreeHeight - sub.height) / 2;
    const layoutNode: LayoutNode = {
      node: sub.node,
      x,
      y,
      width: sub.width,
      height: sub.height,
      branchColorIndex: sub.branchColorIndex,
      collapsed: sub.collapsed,
      hiddenDescendantCount: sub.hiddenDescendantCount,
      parent,
    };
    nodes.push(layoutNode);
    maxX = Math.max(maxX, x + sub.width + (sub.node.children.length > 0 ? 22 : 0));
    maxY = Math.max(maxY, y + sub.height);

    if (sub.children.length > 0) {
      const totalChildH =
        sub.children.reduce((acc, c) => acc + c.subtreeHeight, 0) + (sub.children.length - 1) * V_GAP;
      let cursorY = topY + (sub.subtreeHeight - totalChildH) / 2;
      const childX = x + sub.width + H_GAP;
      for (const child of sub.children) {
        place(child, childX, cursorY, layoutNode);
        cursorY += child.subtreeHeight + V_GAP;
      }
    }
  };

  place(tree, PADDING_X, PADDING_Y);
  return {
    nodes,
    width: Math.max(360, maxX + PADDING_X),
    height: Math.max(160, maxY + PADDING_Y),
  };
}

function collectBranchIds(node: MindMapNode, out: string[] = []): string[] {
  if (node.depth >= 1 && node.children.length > 0) out.push(node.id);
  for (const c of node.children) collectBranchIds(c, out);
  return out;
}

function MindMapCanvas({
  root,
  collapsedIds,
  onToggleCollapse,
  scale,
  pan,
  onPanChange,
  onZoomDelta,
  dark,
  svgRef,
  fullscreen,
}: {
  root: MindMapNode;
  collapsedIds: ReadonlySet<string>;
  onToggleCollapse: (id: string) => void;
  scale: number;
  pan: { x: number; y: number };
  onPanChange: (next: { x: number; y: number }) => void;
  onZoomDelta: (delta: number) => void;
  dark: boolean;
  svgRef: React.RefObject<SVGSVGElement | null>;
  fullscreen?: boolean;
}) {
  const layout = useMemo(() => computeMindMapLayout(root, collapsedIds), [root, collapsedIds]);
  const palette = dark ? DARK_BRANCH_COLORS : BRANCH_COLORS;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setContainerWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitScale =
    containerWidth > 48 && layout.width > containerWidth - 24
      ? Math.max(0.55, (containerWidth - 24) / layout.width)
      : 1;
  const effectiveScale = fitScale * scale;

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-mm-toggle]")) return;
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

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative overflow-hidden bg-background/60 select-none",
        fullscreen ? "h-[72vh] w-full" : "min-h-[220px] max-h-[460px] w-full",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
    >
      <div
        className="flex min-h-full min-w-full items-center justify-center p-2"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${effectiveScale})`,
          transformOrigin: "center center",
          transition: dragging ? "none" : "transform 140ms cubic-bezier(0.23, 1, 0.32, 1)",
        }}
      >
        <svg
          ref={svgRef}
          xmlns="http://www.w3.org/2000/svg"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block max-w-none overflow-visible"
          role="img"
          aria-label={`思维导图：${root.label}`}
        >
          {/* Curved Bezier edges */}
          {layout.nodes.map((item) => {
            if (!item.parent) return null;
            const p = item.parent;
            const x1 = p.x + p.width;
            const y1 = p.y + p.height / 2;
            const x2 = item.x;
            const y2 = item.y + item.height / 2;
            const cx = x1 + (x2 - x1) * 0.52;
            const stroke = palette[item.branchColorIndex] ?? palette[0]!;
            return (
              <path
                key={`edge-${item.node.id}`}
                d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke={stroke}
                strokeWidth={item.node.depth === 1 ? 2 : 1.5}
                strokeOpacity={item.node.depth === 1 ? 0.72 : 0.48}
              />
            );
          })}

          {/* Nodes */}
          {layout.nodes.map((item) => {
            const isRoot = item.node.depth === 0;
            const isBranch = item.node.depth === 1;
            const color = palette[item.branchColorIndex] ?? palette[0]!;
            const lines = wrapLabel(item.node.label, isRoot ? 20 : 26);
            const fontSize = isRoot ? 13.5 : isBranch ? 12.5 : 12;
            const lineH = fontSize + 5;
            const textStartY = item.y + (item.height - lines.length * lineH) / 2 + fontSize * 0.85;
            const hasChildren = item.node.children.length > 0;

            return (
              <g key={item.node.id} data-testid={`mindmap-node-${item.node.id}`}>
                <rect
                  x={item.x}
                  y={item.y}
                  width={item.width}
                  height={item.height}
                  rx={isRoot ? 12 : 8}
                  fill={
                    isRoot
                      ? color
                      : isBranch
                        ? "var(--token-surface)"
                        : "var(--token-canvas)"
                  }
                  stroke={color}
                  strokeWidth={isRoot ? 0 : isBranch ? 1.5 : 1}
                  strokeOpacity={isBranch ? 0.65 : 0.35}
                />
                {lines.map((line, lineIdx) => (
                  <text
                    key={lineIdx}
                    x={item.x + item.width / 2}
                    y={textStartY + lineIdx * lineH}
                    textAnchor="middle"
                    fontSize={fontSize}
                    fontWeight={isRoot ? 600 : isBranch ? 600 : 400}
                    fill={isRoot ? "var(--token-canvas)" : "var(--token-ink)"}
                    style={{ fontFamily: "var(--sans)" }}
                  >
                    {line}
                  </text>
                ))}
                {hasChildren && !isRoot && (
                  <g
                    data-mm-toggle="true"
                    data-testid={`mindmap-toggle-${item.node.id}`}
                    className="cursor-pointer"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleCollapse(item.node.id);
                    }}
                  >
                    <circle
                      cx={item.x + item.width + 9}
                      cy={item.y + item.height / 2}
                      r={8}
                      fill={item.collapsed ? color : "var(--token-canvas)"}
                      stroke={color}
                      strokeWidth={1.25}
                    />
                    <text
                      x={item.x + item.width + 9}
                      y={item.y + item.height / 2 + 3.5}
                      textAnchor="middle"
                      fontSize={12}
                      fontWeight={600}
                      fill={item.collapsed ? "var(--token-canvas)" : color}
                      style={{ fontFamily: "var(--mono)" }}
                    >
                      {item.collapsed ? `${item.hiddenDescendantCount}` : "−"}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function MindMapView({
  code,
  dark = false,
  stateKey = null,
}: {
  code: string;
  dark?: boolean;
  stateKey?: string | null;
}) {
  const root = useMemo(() => parseMindMapTree(code), [code]);
  const [viewMode, setViewMode] = usePersistedBlockState<"diagram" | "source">(
    stateKey ? `${stateKey}:mindmap:mode` : null,
    "diagram",
  );
  const [collapsedList, setCollapsedList] = usePersistedBlockState<string[]>(
    stateKey ? `${stateKey}:mindmap:collapsed` : null,
    [],
  );
  const collapsedIds = useMemo(() => new Set(collapsedList), [collapsedList]);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const fullSvgRef = useRef<SVGSVGElement | null>(null);

  const branchIds = useMemo(() => (root ? collectBranchIds(root) : []), [root]);
  const allCollapsed = branchIds.length > 0 && branchIds.every((id) => collapsedIds.has(id));

  const toggleCollapse = useCallback(
    (id: string) => {
      setCollapsedList((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return Array.from(next);
      });
    },
    [setCollapsedList],
  );

  const toggleAllBranches = () => {
    if (allCollapsed) {
      setCollapsedList([]);
    } else {
      setCollapsedList([...branchIds]);
    }
  };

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
    const el = fullscreen ? fullSvgRef.current : svgRef.current;
    if (!el) return;
    const serialized = new XMLSerializer().serializeToString(el);
    const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "mindmap.svg";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (!root) {
    return (
      <div className="console-msg-codeblock">
        <div className="console-msg-code-head">
          <span className="console-msg-code-lang">mindmap</span>
        </div>
        <pre className="console-msg-code">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div data-testid="markdown-mindmap" className="console-msg-codeblock">
      <div className="console-msg-code-head flex-wrap">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <Network aria-hidden="true" className="size-3.5 text-brand" />
          <span>思维导图</span>
        </span>
        <div className="flex items-center gap-0.5">
          {viewMode === "diagram" && (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="缩小"
                aria-label="缩小导图"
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
                aria-label="放大导图"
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
              {branchIds.length > 0 && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title={allCollapsed ? "展开全部节点" : "收起分支节点"}
                  aria-label={allCollapsed ? "展开全部节点" : "收起分支节点"}
                  onClick={toggleAllBranches}
                >
                  {allCollapsed ? (
                    <UnfoldHorizontal aria-hidden="true" className="size-3.5" />
                  ) : (
                    <Minimize2 aria-hidden="true" className="size-3" />
                  )}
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
                aria-label="全屏查看思维导图"
                onClick={() => setFullscreen(true)}
              >
                <Maximize2 aria-hidden="true" className="size-3" />
              </Button>
            </>
          )}
          <Button
            type="button"
            size="xs"
            variant={viewMode === "source" ? "secondary" : "ghost"}
            className="h-6 px-2 text-xs"
            onClick={() => setViewMode((v) => (v === "diagram" ? "source" : "diagram"))}
          >
            <Code2 aria-hidden="true" className="size-3" />
            <span>{viewMode === "diagram" ? "源码" : "导图"}</span>
          </Button>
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

      {viewMode === "diagram" ? (
        <MindMapCanvas
          root={root}
          collapsedIds={collapsedIds}
          onToggleCollapse={toggleCollapse}
          scale={scale}
          pan={pan}
          onPanChange={setPan}
          onZoomDelta={adjustZoom}
          dark={dark}
          svgRef={svgRef}
        />
      ) : (
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      )}

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogPopup className="max-w-5xl p-0 overflow-hidden">
          <DialogHeader className="border-b border-border/70 px-4 py-3">
            <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
              <Network aria-hidden="true" className="size-4 text-brand" />
              <span>思维导图 · {root.label}</span>
            </DialogTitle>
          </DialogHeader>
          <MindMapCanvas
            root={root}
            collapsedIds={collapsedIds}
            onToggleCollapse={toggleCollapse}
            scale={scale}
            pan={pan}
            onPanChange={setPan}
            onZoomDelta={adjustZoom}
            dark={dark}
            svgRef={fullSvgRef}
            fullscreen
          />
        </DialogPopup>
      </Dialog>
    </div>
  );
}
