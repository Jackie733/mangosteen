import { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  Copy,
  Download,
  Maximize2,
  Table2,
} from "lucide-react";
import type { Chart as ChartInstance, ChartConfiguration } from "chart.js";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  formatChartAsTsv,
  formatChartValue,
  parseChartSpec,
  type NormalizedChartSpec,
} from "../../lib/chartSpec.ts";
import { usePersistedBlockState } from "../../lib/markdownBlockState.ts";
import { cn } from "../../lib/utils.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";

const LIGHT_PALETTE = [
  "#7a2264", // Mangosteen plum
  "#1d4ed8", // Slate cobalt
  "#15803d", // Forest green
  "#b45309", // Warm ochre
  "#0f766e", // Muted teal
  "#6d28d9", // Deep violet
];

const DARK_PALETTE = [
  "#d87cc4",
  "#93c5fd",
  "#34d399",
  "#fbbf24",
  "#5eead4",
  "#c4b5fd",
];

let chartJsPromise: Promise<typeof import("chart.js/auto")> | null = null;

function loadChartJs(): Promise<typeof import("chart.js/auto")> {
  if (!chartJsPromise) {
    chartJsPromise = import("chart.js/auto");
  }
  return chartJsPromise;
}

function hexToRgba(color: string, alpha: number): string {
  const hex = color.trim();
  if (!hex.startsWith("#")) return color;
  const clean = hex.slice(1);
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return color;
}

function buildChartConfig(spec: NormalizedChartSpec, dark: boolean): ChartConfiguration {
  const palette = dark ? DARK_PALETTE : LIGHT_PALETTE;
  const textColor = dark ? "#d4d4d8" : "#3f3f46";
  const mutedColor = dark ? "#a1a1aa" : "#71717a";
  const gridColor = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)";
  const isRadial = spec.type === "pie" || spec.type === "doughnut" || spec.type === "polarArea";
  const isRadar = spec.type === "radar";

  const datasets = spec.datasets.map((ds, idx) => {
    const baseColor = ds.color ?? palette[idx % palette.length]!;
    if (isRadial) {
      const sliceColors = ds.data.map((_, ptIdx) => palette[ptIdx % palette.length]!);
      return {
        label: ds.label,
        data: ds.data as number[],
        backgroundColor: sliceColors.map((c) => hexToRgba(c, dark ? 0.82 : 0.85)),
        borderColor: dark ? "#18181b" : "#ffffff",
        borderWidth: 1.5,
      };
    }
    if (spec.type === "line" || isRadar) {
      return {
        label: ds.label,
        data: ds.data as number[],
        borderColor: baseColor,
        backgroundColor: hexToRgba(baseColor, isRadar ? 0.22 : 0.14),
        borderWidth: 2,
        pointRadius: ds.data.length > 40 ? 0 : 3,
        pointHoverRadius: 5,
        tension: 0.25,
        fill: isRadar,
      };
    }
    return {
      label: ds.label,
      data: ds.data as Array<number | { x: number; y: number }>,
      backgroundColor: hexToRgba(baseColor, dark ? 0.8 : 0.82),
      borderColor: baseColor,
      borderWidth: 1,
      borderRadius: spec.type === "bar" ? 4 : undefined,
      maxBarThickness: spec.type === "bar" ? 44 : undefined,
    };
  });

  const cartesianScales =
    !isRadial && !isRadar
      ? {
          x: {
            stacked: spec.stacked,
            grid: { color: spec.horizontal ? gridColor : "transparent" },
            ticks: { color: mutedColor, font: { size: 11 } },
          },
          y: {
            stacked: spec.stacked,
            beginAtZero: spec.type === "bar",
            grid: { color: gridColor },
            ticks: { color: mutedColor, font: { size: 11 } },
          },
        }
      : isRadar
        ? {
            r: {
              grid: { color: gridColor },
              angleLines: { color: gridColor },
              pointLabels: { color: textColor, font: { size: 11 } },
              ticks: { color: mutedColor, backdropColor: "transparent", font: { size: 10 } },
            },
          }
        : undefined;

  return {
    type: spec.type,
    data: {
      labels: spec.type === "scatter" ? undefined : spec.labels,
      datasets: datasets as ChartConfiguration["data"]["datasets"],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 180 },
      indexAxis: spec.horizontal && spec.type === "bar" ? "y" : "x",
      plugins: {
        legend: {
          display: spec.showLegend,
          position: isRadial ? "right" : "top",
          labels: {
            color: textColor,
            boxWidth: 10,
            boxHeight: 10,
            padding: 12,
            font: { size: 12 },
          },
        },
        tooltip: {
          backgroundColor: dark ? "#27272a" : "#18181b",
          titleColor: "#fafafa",
          bodyColor: "#e4e4e7",
          padding: 10,
          cornerRadius: 8,
        },
      },
      ...(cartesianScales ? { scales: cartesianScales } : {}),
    },
  };
}

function ChartCanvas({
  spec,
  dark,
  fullscreen,
  onChartReady,
}: {
  spec: NormalizedChartSpec;
  dark: boolean;
  fullscreen?: boolean;
  onChartReady?: (instance: ChartInstance | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let chart: ChartInstance | null = null;
    setLoading(true);
    setError(null);

    void loadChartJs()
      .then((mod) => {
        if (cancelled || !canvasRef.current) return;
        const ChartCtor = mod.default;
        chart = new ChartCtor(canvasRef.current, buildChartConfig(spec, dark));
        onChartReady?.(chart);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "图表渲染失败");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      onChartReady?.(null);
      if (chart) {
        chart.destroy();
      }
    };
  }, [spec, dark, onChartReady]);

  return (
    <div
      className={cn(
        "relative w-full bg-background/60 p-4",
        fullscreen ? "h-[68vh]" : "h-[300px]",
      )}
    >
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5 text-brand" />
          <span>加载图表…</span>
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-destructive-foreground">
          {error}
        </div>
      )}
      <canvas ref={canvasRef} data-testid="chart-block-canvas" />
    </div>
  );
}

function ChartDataTable({ spec }: { spec: NormalizedChartSpec }) {
  if (spec.type === "scatter") {
    return (
      <ScrollArea className="max-h-[320px]" overscrollContain>
        <table className="console-msg-table w-full text-xs">
          <thead>
            <tr>
              <th>系列</th>
              <th>X</th>
              <th>Y</th>
            </tr>
          </thead>
          <tbody>
            {spec.datasets.flatMap((ds, dsIdx) =>
              ds.data.map((pt, ptIdx) =>
                pt && typeof pt === "object" ? (
                  <tr key={`${dsIdx}-${ptIdx}`}>
                    <td>{ds.label}</td>
                    <td className="font-mono tabular-nums">{pt.x}</td>
                    <td className="font-mono tabular-nums">{pt.y}</td>
                  </tr>
                ) : null,
              ),
            )}
          </tbody>
        </table>
      </ScrollArea>
    );
  }

  return (
    <ScrollArea className="max-h-[320px]" overscrollContain>
      <table className="console-msg-table w-full text-xs">
        <thead>
          <tr>
            <th>类目</th>
            {spec.datasets.map((ds, idx) => (
              <th key={idx}>{ds.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {spec.labels.map((label, rowIdx) => (
            <tr key={rowIdx}>
              <td>{label}</td>
              {spec.datasets.map((ds, dsIdx) => (
                <td key={dsIdx} className="font-mono tabular-nums">
                  {formatChartValue(ds.data[rowIdx], spec.unit)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

export function ChartBlock({
  code,
  streaming = false,
  stateKey = null,
}: {
  code: string;
  streaming?: boolean;
  stateKey?: string | null;
}) {
  const theme = useUiStore((s) => s.resolvedTheme);
  const dark = theme === "dark";
  const spec = useMemo(() => (streaming ? null : parseChartSpec(code)), [code, streaming]);
  const [viewMode, setViewMode] = usePersistedBlockState<"chart" | "table" | "source">(
    stateKey ? `${stateKey}:chart:mode` : null,
    "chart",
  );
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState<"tsv" | "source" | null>(null);
  const chartInstanceRef = useRef<ChartInstance | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (streaming) {
    return (
      <div data-testid="chart-block-streaming" className="console-msg-codeblock">
        <div className="console-msg-code-head">
          <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <Spinner className="size-3.5 text-brand" />
            <span className="text-foreground">正在生成数据图表…</span>
          </span>
        </div>
        <div className="flex min-h-[200px] flex-col items-center justify-center gap-2 bg-background/60 px-4 py-8 text-xs text-muted-foreground">
          <BarChart3 aria-hidden="true" className="size-5 text-brand/70" />
          <span>图表数据生成完成后将自动渲染</span>
        </div>
      </div>
    );
  }

  if (!spec) {
    return (
      <div className="console-msg-codeblock" data-testid="markdown-codeblock" data-lang="chart">
        <div className="console-msg-code-head">
          <span className="console-msg-code-lang">chart</span>
        </div>
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      </div>
    );
  }

  const handleCopy = async (kind: "tsv" | "source") => {
    const text = kind === "tsv" ? formatChartAsTsv(spec) : code;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(kind);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(null), 1600);
    }
  };

  const handleExportPng = () => {
    const chart = chartInstanceRef.current;
    if (!chart) return;
    const url = chart.toBase64Image("image/png", 1);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(spec.title || "chart").replace(/[^\w\u4e00-\u9fff.-]+/g, "_").slice(0, 40)}.png`;
    a.click();
  };

  return (
    <div data-testid="markdown-chart" className="console-msg-codeblock">
      <div className="console-msg-code-head flex-wrap">
        <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <BarChart3 aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
          <span className="truncate text-foreground">{spec.title || "数据图表"}</span>
          {spec.subtitle && (
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              · {spec.subtitle}
            </span>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <SegmentedControl size="sm" className="p-0.5">
            <SegmentedControlItem
              data-testid="chart-tab-chart"
              data-checked={viewMode === "chart" ? "" : undefined}
              onClick={() => setViewMode("chart")}
              className="h-5 px-2 text-xs"
            >
              图表
            </SegmentedControlItem>
            <SegmentedControlItem
              data-testid="chart-tab-table"
              data-checked={viewMode === "table" ? "" : undefined}
              onClick={() => setViewMode("table")}
              className="h-5 px-2 text-xs"
            >
              数据
            </SegmentedControlItem>
            <SegmentedControlItem
              data-testid="chart-tab-source"
              data-checked={viewMode === "source" ? "" : undefined}
              onClick={() => setViewMode("source")}
              className="h-5 px-2 text-xs"
            >
              源码
            </SegmentedControlItem>
          </SegmentedControl>

          {viewMode === "chart" && (
            <>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="导出 PNG"
                aria-label="导出 PNG"
                onClick={handleExportPng}
              >
                <Download aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="全屏查看图表"
                aria-label="全屏查看图表"
                onClick={() => setFullscreen(true)}
              >
                <Maximize2 aria-hidden="true" className="size-3.5" />
              </Button>
            </>
          )}

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={copied === "tsv" ? "已复制数据 (TSV)" : "复制数据表 (TSV)"}
            aria-label="复制数据表"
            onClick={() => void handleCopy("tsv")}
          >
            {copied === "tsv" ? (
              <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
            ) : (
              <Table2 aria-hidden="true" className="size-3.5" />
            )}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={copied === "source" ? "已复制 JSON" : "复制 JSON"}
            aria-label="复制 JSON"
            onClick={() => void handleCopy("source")}
          >
            {copied === "source" ? (
              <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      </div>

      {viewMode === "chart" ? (
        <ChartCanvas
          spec={spec}
          dark={dark}
          onChartReady={(inst) => {
            chartInstanceRef.current = inst;
          }}
        />
      ) : viewMode === "table" ? (
        <div className="p-3">
          <ChartDataTable spec={spec} />
        </div>
      ) : (
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      )}

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogPopup className="max-w-5xl overflow-hidden p-0">
          <DialogHeader className="border-b border-border px-4 py-3">
            <DialogTitle className="flex items-center gap-2 text-base font-semibold">
              <BarChart3 aria-hidden="true" className="size-4 text-brand" />
              <span>{spec.title || "数据图表"}</span>
            </DialogTitle>
          </DialogHeader>
          <ChartCanvas spec={spec} dark={dark} fullscreen />
        </DialogPopup>
      </Dialog>
    </div>
  );
}
