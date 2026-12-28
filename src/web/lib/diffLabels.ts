import type {
  ChangedFile,
  DiffEvidenceStatus,
  DiffFilesScope,
  TaskBranchMode,
  TaskDiffStats,
} from "../../core/types.ts";
import type { FilePatch } from "./taskDiff.ts";

export const DIFF_SURFACE_TITLE = "代码变更";
export const DIFF_MINUS_SIGN = "−";

export const DIFF_COPY = {
  emptyTitle: "暂无代码变更",
  unavailableTitle: "无法获取代码变更",
  unavailableFallback: "当前环境暂无法生成差异对比",
  binaryFile: "二进制文件，暂不支持文本差异预览",
  omittedFile: "文件内容已省略",
  truncatedPatch: "补丁因截断未包含",
  noPatchPreview: "无可预览补丁",
  truncatedBadge: "Diff 已截断",
  remoteTruncatedNotice: "仅显示部分变更，完整内容请在主控查看。",
} as const;

export interface DiffComparisonInput {
  baseBranch?: string | null;
  baseHead?: string | null;
  branch?: string | null;
  branchMode?: TaskBranchMode | null;
  isWorktree?: boolean;
  taskStatus?: "open" | "closed" | string | null;
  deliveryCommitShortHash?: string | null;
  deliveryMode?: "local_merge" | "pr" | "branch_commit" | null;
  filesScope?: DiffFilesScope | null;
  baselineAvailable?: boolean;
}

export interface DiffComparisonDescriptor {
  baseRole: "基准";
  baseLabel: string;
  candidateRole: "当前" | "快照";
  candidateLabel: string;
  directionLabel: string;
  compactLabel: string;
  ariaLabel: string;
}

export const TOOL_PATCH_COMPARISON: DiffComparisonDescriptor = {
  baseRole: "基准",
  baseLabel: "编辑前",
  candidateRole: "当前",
  candidateLabel: "编辑后",
  directionLabel: "单次变更 · 编辑前 → 编辑后",
  compactLabel: "编辑前 → 编辑后",
  ariaLabel: "单次工具变更对比：从编辑前到编辑后",
};

function cleanRef(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function shortCommit(hash: string | null | undefined): string | null {
  const clean = cleanRef(hash);
  if (!clean) return null;
  return clean.slice(0, 7);
}

/**
 * Resolves consistent, unambiguous base -> candidate comparison labels for all
 * task-level Diff entry points (desktop RightPanel, header pill, remote drawer).
 */
export function resolveDiffComparison(input?: DiffComparisonInput | null): DiffComparisonDescriptor {
  const baseBranch = cleanRef(input?.baseBranch);
  const baseShort = shortCommit(input?.baseHead);
  const branch = cleanRef(input?.branch);
  const deliveryShort = shortCommit(input?.deliveryCommitShortHash);
  const isClosed = input?.taskStatus === "closed";

  const baseLabel = baseBranch ?? (baseShort ? `HEAD ${baseShort}` : "基线版本");

  let candidateRole: "当前" | "快照" = "当前";
  let candidateLabel: string;

  if (isClosed) {
    candidateRole = "快照";
    if (deliveryShort) {
      candidateLabel = `已交付 ${deliveryShort}`;
    } else if (branch && branch !== baseBranch) {
      candidateLabel = branch;
    } else {
      candidateLabel = "任务快照";
    }
  } else if (branch && branch !== baseBranch) {
    candidateLabel = `${branch} · 工作区`;
  } else {
    candidateLabel = "工作区";
  }

  const directionLabel = `基准 ${baseLabel} → ${candidateRole} ${candidateLabel}`;
  const compactLabel = `${baseLabel} → ${candidateLabel}`;
  const ariaLabel = `对比方向：从基准 ${baseLabel} 到${candidateRole} ${candidateLabel}`;

  return {
    baseRole: "基准",
    baseLabel,
    candidateRole,
    candidateLabel,
    directionLabel,
    compactLabel,
    ariaLabel,
  };
}

export interface DiffScopeStatsInput {
  stats?: TaskDiffStats | null;
  displayedFilesCount?: number | null;
  filesTruncated?: boolean;
  diffTruncated?: boolean;
}

export interface DiffScopeStats {
  totalFiles: number;
  displayedFiles: number;
  isFileListPartial: boolean;
  additions: number;
  deletions: number;
  hasChanges: boolean;
  fileCountLabel: string;
  shortFileCountLabel: string;
  additionsLabel: string;
  deletionsLabel: string;
  ariaSummary: string;
}

export function formatDiffStatsDelta(
  additions: number,
  deletions: number,
): {
  additionsLabel: string;
  deletionsLabel: string;
  inlineLabel: string;
  ariaLabel: string;
} {
  const safeAdd = Math.max(0, Math.trunc(additions));
  const safeDel = Math.max(0, Math.trunc(deletions));
  const additionsLabel = `+${safeAdd}`;
  const deletionsLabel = `${DIFF_MINUS_SIGN}${safeDel}`;
  return {
    additionsLabel,
    deletionsLabel,
    inlineLabel: `${additionsLabel} ${deletionsLabel}`,
    ariaLabel: `新增 ${safeAdd} 行，删除 ${safeDel} 行`,
  };
}

/**
 * Aligns file count and +/- line stats with the displayed file scope.
 * When `displayedFilesCount` is provided and not truncated, file counts strictly
 * match the displayed file list; when truncated, both displayed and total counts
 * are surfaced explicitly.
 */
export function resolveDiffScopeStats(input: DiffScopeStatsInput): DiffScopeStats {
  const rawStatsFiles = Math.max(0, Math.trunc(input.stats?.filesChanged ?? 0));
  const hasDisplayed =
    typeof input.displayedFilesCount === "number" && Number.isFinite(input.displayedFilesCount);
  const displayedFiles = hasDisplayed
    ? Math.max(0, Math.trunc(input.displayedFilesCount!))
    : rawStatsFiles;
  const totalFiles = hasDisplayed
    ? input.filesTruncated
      ? Math.max(rawStatsFiles, displayedFiles)
      : displayedFiles
    : rawStatsFiles;
  const isFileListPartial = Boolean(hasDisplayed && input.filesTruncated && totalFiles > displayedFiles);

  const additions = Math.max(0, Math.trunc(input.stats?.additions ?? 0));
  const deletions = Math.max(0, Math.trunc(input.stats?.deletions ?? 0));
  const hasChanges = totalFiles > 0 || additions > 0 || deletions > 0;
  const delta = formatDiffStatsDelta(additions, deletions);

  const shortFileCountLabel = `${totalFiles} 个文件`;
  const fileCountLabel = isFileListPartial
    ? `已显示 ${displayedFiles} / ${totalFiles} 个文件`
    : shortFileCountLabel;
  const ariaSummary = `${fileCountLabel}，${delta.ariaLabel}`;

  return {
    totalFiles,
    displayedFiles,
    isFileListPartial,
    additions,
    deletions,
    hasChanges,
    fileCountLabel,
    shortFileCountLabel,
    additionsLabel: delta.additionsLabel,
    deletionsLabel: delta.deletionsLabel,
    ariaSummary,
  };
}

export function resolveFileLineStats(
  file: Pick<ChangedFile, "additions" | "deletions">,
  patch?: Pick<FilePatch, "kind" | "additions" | "deletions"> | null,
): { additions: number; deletions: number; hasStats: boolean } | null {
  const fileHasNumbers = typeof file.additions === "number" || typeof file.deletions === "number";
  const fileAdd = Math.max(0, Math.trunc(file.additions ?? 0));
  const fileDel = Math.max(0, Math.trunc(file.deletions ?? 0));
  const patchHasTextStats = Boolean(patch?.kind === "text" && (patch.additions > 0 || patch.deletions > 0));

  if (fileHasNumbers) {
    if (fileAdd > 0 || fileDel > 0) {
      return { additions: fileAdd, deletions: fileDel, hasStats: true };
    }
    if (patchHasTextStats && patch) {
      return { additions: patch.additions, deletions: patch.deletions, hasStats: true };
    }
    return { additions: 0, deletions: 0, hasStats: false };
  }

  if (patch?.kind === "text") {
    return {
      additions: patch.additions,
      deletions: patch.deletions,
      hasStats: patch.additions > 0 || patch.deletions > 0,
    };
  }

  return null;
}

export function resolveDiffEmptyState(input: {
  diffStatus?: DiffEvidenceStatus | string | null;
  diffReason?: string | null;
  comparison: DiffComparisonDescriptor;
}): { kind: "empty" | "unavailable"; title: string; description: string } {
  if (input.diffStatus === "unavailable") {
    return {
      kind: "unavailable",
      title: DIFF_COPY.unavailableTitle,
      description: cleanRef(input.diffReason) ?? DIFF_COPY.unavailableFallback,
    };
  }
  return {
    kind: "empty",
    title: DIFF_COPY.emptyTitle,
    description: `当前范围（${input.comparison.directionLabel}）内没有文件变更`,
  };
}

export function formatDiffTabTitle(
  scopeStats: DiffScopeStats,
  comparison: DiffComparisonDescriptor,
): string {
  if (!scopeStats.hasChanges) {
    return `${DIFF_SURFACE_TITLE} · ${comparison.directionLabel}`;
  }
  return `${DIFF_SURFACE_TITLE}（${scopeStats.fileCountLabel}，${scopeStats.additionsLabel} ${scopeStats.deletionsLabel}） · ${comparison.directionLabel}`;
}

export function formatDiffPillTitle(
  scopeStats: DiffScopeStats,
  comparison: DiffComparisonDescriptor,
): string {
  return `查看${DIFF_SURFACE_TITLE} · ${comparison.directionLabel} · ${scopeStats.ariaSummary}`;
}

export function formatFileStatusLabel(status: string): string {
  const code = status.trim().toUpperCase();
  if (code === "A" || code === "??") return "新增";
  if (code === "M") return "修改";
  if (code === "D") return "删除";
  if (code.startsWith("R")) return "重命名";
  if (code.startsWith("C")) return "复制";
  return "变更";
}
