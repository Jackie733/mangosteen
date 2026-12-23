/**
 * Pure declarative Chart.js specification parser, sanitizer, and tabular formatter.
 * Accepts both standard Chart.js `{ type, data, options }` JSON and compact
 * `{ type, title, labels, datasets }` shorthand while stripping unsafe keys/callbacks.
 */

export type SupportedChartType =
  | "bar"
  | "line"
  | "pie"
  | "doughnut"
  | "radar"
  | "scatter"
  | "polarArea";

export interface ChartScatterPoint {
  x: number;
  y: number;
}

export interface NormalizedChartDataset {
  label: string;
  data: Array<number | null | ChartScatterPoint>;
  color?: string;
}

export interface NormalizedChartSpec {
  type: SupportedChartType;
  title?: string;
  subtitle?: string;
  labels: string[];
  datasets: NormalizedChartDataset[];
  stacked: boolean;
  horizontal: boolean;
  unit?: string;
  showLegend: boolean;
}

const CHART_LANG_RE = /^(?:chart|chartjs|chart\.js)$/i;
const VALID_CHART_TYPES = new Set<SupportedChartType>([
  "bar",
  "line",
  "pie",
  "doughnut",
  "radar",
  "scatter",
  "polarArea",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.\s,%]+\)|hsla?\(\s*[\d.\s,%deg]+\))$/;

const MAX_DATASETS = 16;
const MAX_POINTS = 500;

export function isChartLanguage(lang: string): boolean {
  return CHART_LANG_RE.test(lang.trim());
}

function sanitizeJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 8 || val === null || val === undefined) return val;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

function cleanText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function cleanColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeDatasetData(
  rawData: unknown,
  type: SupportedChartType,
): Array<number | null | ChartScatterPoint> | null {
  if (!Array.isArray(rawData) || rawData.length === 0 || rawData.length > MAX_POINTS) {
    return null;
  }
  const out: Array<number | null | ChartScatterPoint> = [];
  let validNumericCount = 0;

  for (const item of rawData) {
    if (item === null || item === undefined) {
      out.push(null);
      continue;
    }
    const numeric = toFiniteNumber(item);
    if (numeric !== null) {
      out.push(numeric);
      validNumericCount += 1;
      continue;
    }
    if (type === "scatter" && typeof item === "object" && !Array.isArray(item)) {
      const pt = item as Record<string, unknown>;
      const x = toFiniteNumber(pt.x);
      const y = toFiniteNumber(pt.y);
      if (x !== null && y !== null) {
        out.push({ x, y });
        validNumericCount += 1;
        continue;
      }
    }
    return null;
  }

  return validNumericCount > 0 ? out : null;
}

export function parseChartSpec(raw: string): NormalizedChartSpec | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 * 1024) return null;

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const safe = sanitizeJsonValue(parsedRaw);
  if (!safe || typeof safe !== "object" || Array.isArray(safe)) return null;
  const obj = safe as Record<string, unknown>;

  const rawType = typeof obj.type === "string" ? obj.type.trim() : "";
  const canonicalType = (rawType === "polararea" ? "polarArea" : rawType) as SupportedChartType;
  if (!VALID_CHART_TYPES.has(canonicalType)) return null;

  const dataObj =
    obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;

  const optionsObj =
    obj.options && typeof obj.options === "object" && !Array.isArray(obj.options)
      ? (obj.options as Record<string, unknown>)
      : undefined;
  const pluginsObj =
    optionsObj?.plugins && typeof optionsObj.plugins === "object" && !Array.isArray(optionsObj.plugins)
      ? (optionsObj.plugins as Record<string, unknown>)
      : undefined;
  const titlePlugin =
    pluginsObj?.title && typeof pluginsObj.title === "object" && !Array.isArray(pluginsObj.title)
      ? (pluginsObj.title as Record<string, unknown>)
      : undefined;
  const subtitlePlugin =
    pluginsObj?.subtitle && typeof pluginsObj.subtitle === "object" && !Array.isArray(pluginsObj.subtitle)
      ? (pluginsObj.subtitle as Record<string, unknown>)
      : undefined;
  const legendPlugin =
    pluginsObj?.legend && typeof pluginsObj.legend === "object" && !Array.isArray(pluginsObj.legend)
      ? (pluginsObj.legend as Record<string, unknown>)
      : undefined;
  const scalesObj =
    optionsObj?.scales && typeof optionsObj.scales === "object" && !Array.isArray(optionsObj.scales)
      ? (optionsObj.scales as Record<string, unknown>)
      : undefined;

  const rawDatasets = dataObj.datasets;
  if (!Array.isArray(rawDatasets) || rawDatasets.length === 0 || rawDatasets.length > MAX_DATASETS) {
    return null;
  }

  const datasets: NormalizedChartDataset[] = [];
  let maxLen = 0;
  for (let i = 0; i < rawDatasets.length; i += 1) {
    const rawDs = rawDatasets[i];
    if (!rawDs || typeof rawDs !== "object" || Array.isArray(rawDs)) return null;
    const dsObj = rawDs as Record<string, unknown>;
    const normalizedData = normalizeDatasetData(dsObj.data, canonicalType);
    if (!normalizedData) return null;
    maxLen = Math.max(maxLen, normalizedData.length);
    const color =
      cleanColor(dsObj.color) ??
      cleanColor(dsObj.borderColor) ??
      cleanColor(dsObj.backgroundColor);
    datasets.push({
      label: cleanText(dsObj.label, 80) ?? `系列 ${i + 1}`,
      data: normalizedData,
      ...(color ? { color } : {}),
    });
  }

  let labels: string[] = [];
  if (Array.isArray(dataObj.labels)) {
    if (dataObj.labels.length > MAX_POINTS) return null;
    labels = dataObj.labels.map((l, idx) =>
      typeof l === "string" || typeof l === "number"
        ? (cleanText(String(l), 80) ?? `#${idx + 1}`)
        : `#${idx + 1}`,
    );
  }
  if (canonicalType !== "scatter" && labels.length < maxLen) {
    for (let i = labels.length; i < maxLen; i += 1) {
      labels.push(`#${i + 1}`);
    }
  }

  const title = cleanText(obj.title, 120) ?? cleanText(titlePlugin?.text, 120);
  const subtitle = cleanText(obj.subtitle, 180) ?? cleanText(subtitlePlugin?.text, 180);
  const unit = cleanText(obj.unit, 24);
  const horizontal = optionsObj?.indexAxis === "y" || obj.horizontal === true;

  const scaleX = scalesObj?.x as Record<string, unknown> | undefined;
  const scaleY = scalesObj?.y as Record<string, unknown> | undefined;
  const stacked =
    obj.stacked === true || scaleX?.stacked === true || scaleY?.stacked === true;

  const showLegend =
    typeof legendPlugin?.display === "boolean"
      ? legendPlugin.display
      : datasets.length > 1 || canonicalType === "pie" || canonicalType === "doughnut" || canonicalType === "polarArea";

  return {
    type: canonicalType,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    labels,
    datasets,
    stacked,
    horizontal,
    ...(unit ? { unit } : {}),
    showLegend,
  };
}

export function formatChartValue(value: number | null | ChartScatterPoint | undefined, unit?: string): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") {
    return `(${value.x}, ${value.y})`;
  }
  const formatted = Number.isInteger(value) ? String(value) : Number(value.toFixed(2)).toString();
  return unit ? `${formatted} ${unit}` : formatted;
}

const FORMULA_PREFIX_RE = /^[=+\-@]/;

function escapeTsvCell(raw: string, opts: { literalText?: boolean } = {}): string {
  const flat = raw.replace(/[\t\r\n]+/g, " ");
  if (opts.literalText && FORMULA_PREFIX_RE.test(flat.trimStart())) {
    return `'${flat}`;
  }
  return flat;
}

function serializeRawTsvNumeric(value: number | null | ChartScatterPoint | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    return `(${value.x}, ${value.y})`;
  }
  return String(value);
}

export function formatChartAsTsv(spec: NormalizedChartSpec): string {
  if (spec.type === "scatter") {
    const header = ["系列", "X", "Y"].map((c) => escapeTsvCell(c, { literalText: true })).join("\t");
    const rows: string[] = [];
    for (const ds of spec.datasets) {
      const seriesLabel = escapeTsvCell(ds.label, { literalText: true });
      for (const pt of ds.data) {
        if (pt && typeof pt === "object") {
          rows.push([seriesLabel, String(pt.x), String(pt.y)].join("\t"));
        }
      }
    }
    return [header, ...rows].join("\n");
  }
  const header = ["类目", ...spec.datasets.map((d) => d.label)]
    .map((c) => escapeTsvCell(c, { literalText: true }))
    .join("\t");
  const rows = spec.labels.map((label, idx) =>
    [
      escapeTsvCell(label, { literalText: true }),
      ...spec.datasets.map((d) => serializeRawTsvNumeric(d.data[idx])),
    ].join("\t"),
  );
  return [header, ...rows].join("\n");
}
