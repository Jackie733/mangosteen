import type { AgentRunRecord, RunFailureCategory, RunHandoffMode } from "../../core/types.ts";
import { formatDurationBrief } from "./runUsage.ts";

export type RunBadgeVariant = "success" | "error" | "warning" | "brand" | "outline" | "secondary";

export interface RunStatusMeta {
  status: AgentRunRecord["status"];
  label: string;
  variant: RunBadgeVariant;
}

export interface RunHandoffModeMeta {
  mode: RunHandoffMode;
  label: string;
  title: string;
  variant: RunBadgeVariant;
}

export interface RunFailureCategoryMeta {
  category: RunFailureCategory;
  label: string;
  variant: "warning" | "error";
}

export interface RunCodeChangedMeta {
  changed: boolean;
  label: string;
  variant: "outline" | "secondary";
}

export interface RunErrorSummaryDisplay {
  raw: string;
  singleLine: string;
  preview: string;
  truncated: boolean;
}

export interface IndexedRunEntry {
  seq: number;
  run: AgentRunRecord;
}

export interface ParentRunLinkDisplay {
  parentRunId: string;
  parentSeq: number | null;
  label: string;
  title: string;
  resolved: boolean;
}

const RUN_STATUS_META: Record<AgentRunRecord["status"], RunStatusMeta> = {
  succeeded: { status: "succeeded", label: "成功", variant: "success" },
  failed: { status: "failed", label: "失败", variant: "error" },
  running: { status: "running", label: "进行中", variant: "brand" },
  cancelled: { status: "cancelled", label: "已取消", variant: "secondary" },
};

const RUN_FAILURE_CATEGORY_LABELS: Record<RunFailureCategory, string> = {
  rate_limit: "限流 429",
  quota_exhausted: "额度已耗尽",
  hub_interrupted: "Hub 中断",
  timeout: "运行超时",
  context_overflow: "上下文超限",
  infra_error: "启动异常",
  execution_error: "执行失败",
};

const WARNING_FAILURE_CATEGORIES = new Set<RunFailureCategory>([
  "rate_limit",
  "quota_exhausted",
  "hub_interrupted",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function isValidRunTimestamp(ts: number | null | undefined): ts is number {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0;
}

export function formatRunFullTimestamp(ts: number | null | undefined): string | null {
  if (!isValidRunTimestamp(ts)) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatRunStartedAt(
  startedAt: number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!isValidRunTimestamp(startedAt)) return "时间未知";
  const d = new Date(startedAt);
  if (Number.isNaN(d.getTime())) return "时间未知";
  const now = new Date(nowMs);
  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  if (sameYear) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatRunTimeTooltip(
  run: Pick<AgentRunRecord, "startedAt" | "endedAt" | "status">,
): string {
  const started = formatRunFullTimestamp(run.startedAt);
  const ended = formatRunFullTimestamp(run.endedAt);
  if (started && ended) {
    return `开始 ${started} · 结束 ${ended}`;
  }
  if (started) {
    return run.status === "running" ? `开始 ${started} · 进行中` : `开始 ${started}`;
  }
  if (ended) {
    return `结束 ${ended}`;
  }
  return "无时间记录";
}

export function formatRunDuration(
  run: Pick<AgentRunRecord, "status" | "durationMs" | "startedAt" | "endedAt">,
  nowMs: number = Date.now(),
): string {
  if (run.status === "running") {
    if (Number.isFinite(run.durationMs) && run.durationMs > 0) {
      return formatDurationBrief(run.durationMs);
    }
    if (isValidRunTimestamp(run.startedAt)) {
      return formatDurationBrief(Math.max(0, nowMs - run.startedAt));
    }
    return "进行中";
  }
  if (Number.isFinite(run.durationMs) && run.durationMs > 0) {
    return formatDurationBrief(run.durationMs);
  }
  if (isValidRunTimestamp(run.startedAt) && isValidRunTimestamp(run.endedAt) && run.endedAt >= run.startedAt) {
    return formatDurationBrief(run.endedAt - run.startedAt);
  }
  if (run.durationMs === 0) {
    return "0s";
  }
  return "—";
}

export function getRunStatusMeta(status: AgentRunRecord["status"]): RunStatusMeta {
  return RUN_STATUS_META[status] ?? { status, label: status, variant: "secondary" };
}

export function getRunHandoffModeMeta(mode: RunHandoffMode | undefined): RunHandoffModeMeta | null {
  if (mode === "first_run") {
    return {
      mode,
      label: "首次运行",
      title: "首次运行（新建会话）",
      variant: "secondary",
    };
  }
  if (mode === "native_resume") {
    return {
      mode,
      label: "原生续聊",
      title: "原生会话续聊",
      variant: "outline",
    };
  }
  if (mode === "fresh_handoff") {
    return {
      mode,
      label: "Fresh Handoff",
      title: "跨会话交接（Fresh Handoff）",
      variant: "warning",
    };
  }
  return null;
}

export function getRunFailureCategoryMeta(
  category: RunFailureCategory | undefined,
): RunFailureCategoryMeta | null {
  if (!category) return null;
  const label = RUN_FAILURE_CATEGORY_LABELS[category];
  if (!label) return null;
  return {
    category,
    label,
    variant: WARNING_FAILURE_CATEGORIES.has(category) ? "warning" : "error",
  };
}

export function getRunCodeChangedMeta(codeChanged: boolean | undefined): RunCodeChangedMeta | null {
  if (codeChanged === true) {
    return { changed: true, label: "代码已变更", variant: "outline" };
  }
  if (codeChanged === false) {
    return { changed: false, label: "无代码改动", variant: "secondary" };
  }
  return null;
}

export function formatRunErrorSummary(
  errorSummary: string | undefined,
  maxPreviewLength = 140,
): RunErrorSummaryDisplay | null {
  if (typeof errorSummary !== "string") return null;
  const raw = errorSummary.trim();
  if (!raw) return null;
  const singleLine = raw.replace(/\s+/g, " ");
  const hasNewline = /[\r\n]/.test(raw);
  if (singleLine.length <= maxPreviewLength) {
    return {
      raw,
      singleLine,
      preview: singleLine,
      truncated: hasNewline,
    };
  }
  const clipped = singleLine.slice(0, Math.max(1, maxPreviewLength - 1)).trimEnd();
  return {
    raw,
    singleLine,
    preview: `${clipped}…`,
    truncated: true,
  };
}

export function formatShortRunId(runId: string): string {
  const trimmed = runId.trim();
  if (trimmed.length <= 14) return trimmed;
  const standardMatch = /^run-[a-z0-9]+-([a-z0-9]{4,8})$/i.exec(trimmed);
  if (standardMatch?.[1]) {
    return `run-…${standardMatch[1]}`;
  }
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function buildRunIndexMap(runs: readonly AgentRunRecord[]): Map<string, IndexedRunEntry> {
  const map = new Map<string, IndexedRunEntry>();
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    map.set(run.id, { seq: i + 1, run });
  }
  return map;
}

export function resolveParentRunLink(
  parentRunId: string | undefined,
  runIndexMap: ReadonlyMap<string, IndexedRunEntry>,
): ParentRunLinkDisplay | null {
  if (typeof parentRunId !== "string") return null;
  const normalized = parentRunId.trim();
  if (!normalized) return null;
  const found = runIndexMap.get(normalized);
  if (found) {
    const parentModel = `${found.run.harness}/${found.run.effectiveModel || found.run.model}`;
    return {
      parentRunId: normalized,
      parentSeq: found.seq,
      label: `接续 #${found.seq}`,
      title: `关联上级运行 #${found.seq} · ${found.run.action} · ${parentModel} (${found.run.id})`,
      resolved: true,
    };
  }
  return {
    parentRunId: normalized,
    parentSeq: null,
    label: `接续 ${formatShortRunId(normalized)}`,
    title: `关联上级运行 ${normalized}`,
    resolved: false,
  };
}
