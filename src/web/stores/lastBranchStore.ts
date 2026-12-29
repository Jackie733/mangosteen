import { create } from "zustand";
import {
  BRANCH_REF_SOURCES,
  TASK_BRANCH_MODES,
  type BranchRefSource,
  type ProjectBranchesResponse,
  type TaskBranchMode,
} from "../../core/types.ts";
import {
  browserStorage,
  normalizeRuntimeStorageId,
  readRuntimeScopedPrefixedEntries,
  scopedStoragePrefix,
  type StorageLike,
} from "./storageHelpers.ts";

/** 按项目记住 Composer 上次显式选择的分支执行模式与分支，仅保存在本地浏览器。 */
export const LAST_BRANCH_KEY_PREFIX = "mgs-composer-last-branch::";

export interface BranchSelection {
  branchMode: TaskBranchMode;
  branch: string;
  branchSource: BranchRefSource;
}

export interface LastBranchState {
  runtimeId: string | null;
  selectionsByProject: Record<string, BranchSelection>;
  setRuntimeId: (runtimeId: string | null) => void;
  rememberBranch: (projectKey: string, selection: BranchSelection) => void;
  clearRememberedBranch: (projectKey: string) => void;
}

export function normalizeBranchSelection(raw: unknown): BranchSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const val = raw as { branchMode?: unknown; branch?: unknown; branchSource?: unknown };
  const branchMode =
    typeof val.branchMode === "string"
      ? TASK_BRANCH_MODES.find((m) => m === val.branchMode)
      : undefined;
  const branch = typeof val.branch === "string" ? val.branch.trim() : "";
  const branchSource =
    typeof val.branchSource === "string"
      ? BRANCH_REF_SOURCES.find((s) => s === val.branchSource) ?? "local"
      : "local";
  if (!branchMode || !branch) return null;
  return { branchMode, branch, branchSource };
}

function readAllSelections(
  storage: StorageLike | null,
  runtimeId: string | null,
): Record<string, BranchSelection> | null {
  const entries = readRuntimeScopedPrefixedEntries(storage, LAST_BRANCH_KEY_PREFIX, runtimeId);
  if (entries === null) return null;
  const out: Record<string, BranchSelection> = {};
  for (const [projectKey, raw] of entries) {
    if (!raw) continue;
    try {
      const parsed = normalizeBranchSelection(JSON.parse(raw));
      if (parsed) out[projectKey] = parsed;
    } catch {
      // Ignore corrupt entry.
    }
  }
  return out;
}

export function createLastBranchStore(
  storage: StorageLike | null = browserStorage(),
  initialRuntimeId: string | null = null,
) {
  const normalizedInitial = normalizeRuntimeStorageId(initialRuntimeId);
  return create<LastBranchState>((set, get) => ({
    runtimeId: normalizedInitial,
    selectionsByProject: readAllSelections(storage, normalizedInitial) ?? {},
    setRuntimeId: (nextRuntimeId) => {
      const normalized = normalizeRuntimeStorageId(nextRuntimeId);
      if (normalized === get().runtimeId) return;
      set({
        runtimeId: normalized,
        selectionsByProject: readAllSelections(storage, normalized) ?? {},
      });
    },
    rememberBranch: (projectKey, selection) => {
      const normalized = normalizeBranchSelection(selection);
      if (!projectKey || !normalized) return;
      const runtimeId = get().runtimeId;
      try {
        storage?.setItem(
          `${scopedStoragePrefix(LAST_BRANCH_KEY_PREFIX, runtimeId)}${projectKey}`,
          JSON.stringify(normalized),
        );
      } catch {
        // Ignore quota / sandbox errors.
      }
      set({
        selectionsByProject: {
          ...get().selectionsByProject,
          [projectKey]: normalized,
        },
      });
    },
    clearRememberedBranch: (projectKey) => {
      if (!projectKey) return;
      const runtimeId = get().runtimeId;
      try {
        storage?.removeItem(`${scopedStoragePrefix(LAST_BRANCH_KEY_PREFIX, runtimeId)}${projectKey}`);
      } catch {
        // Ignore.
      }
      const next = { ...get().selectionsByProject };
      delete next[projectKey];
      set({ selectionsByProject: next });
    },
  }));
}

export const useLastBranchStore = createLastBranchStore();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    const runtimeId = useLastBranchStore.getState().runtimeId;
    const activePrefix = scopedStoragePrefix(LAST_BRANCH_KEY_PREFIX, runtimeId);
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(activePrefix))) {
      const latest = readAllSelections(browserStorage(), runtimeId);
      if (latest !== null) useLastBranchStore.setState({ selectionsByProject: latest });
    }
  });
}

export interface BranchSelectionValidation {
  valid: boolean;
  reason: string | null;
}

export function validateBranchSelection(
  selection: BranchSelection,
  branches: ProjectBranchesResponse | null | undefined,
): BranchSelectionValidation {
  if (!branches || !branches.isGitRepo) {
    return { valid: true, reason: null };
  }
  if (selection.branchSource === "remote") {
    const match = branches.remote.find((b) => b.name === selection.branch);
    if (!match) {
      return {
        valid: false,
        reason: `所选远端分支 origin/${selection.branch} 已不存在，请重新选择分支`,
      };
    }
    if (selection.branchMode !== "spawn" && !match.remoteOnly) {
      return {
        valid: false,
        reason: `本地已存在同名分支 ${selection.branch}，请选择本地分支或切换为「新建 Worktree」模式`,
      };
    }
    return { valid: true, reason: null };
  }
  const match = branches.local.find((b) => b.name === selection.branch);
  if (!match) {
    return {
      valid: false,
      reason: `所选本地分支 ${selection.branch} 已不存在，请重新选择分支`,
    };
  }
  if (selection.branchMode === "attach" && match.checkedOutIn === "main") {
    return {
      valid: false,
      reason: `分支 ${selection.branch} 当前已在主目录检出，请改选「主目录直跑」或「新建 Worktree」模式`,
    };
  }
  if (selection.branchMode === "attach" && match.checkedOutIn === "worktree") {
    return {
      valid: false,
      reason: match.checkedOutTaskTitle
        ? `分支 ${selection.branch} 已被任务「${match.checkedOutTaskTitle}」占用，请重新选择分支`
        : `分支 ${selection.branch} 已被其他 Worktree 占用，请重新选择分支`,
    };
  }
  if (selection.branchMode === "main_dir" && match.checkedOutIn === "worktree") {
    return {
      valid: false,
      reason: `分支 ${selection.branch} 已被其他 Worktree 占用，无法在主目录同时检出，请重新选择分支`,
    };
  }
  return { valid: true, reason: null };
}

export interface EffectiveBranchState {
  selection: BranchSelection | null;
  error: string | null;
  isExplicitDraft: boolean;
}

/**
 * Resolves the effective branch + mode shown in the Composer:
 * 1. Explicit per-draft selection is NEVER silently replaced on refresh; if the ref disappears or
 *    becomes occupied, it is preserved alongside a blocking `error` asking the user to re-select.
 * 2. Project-remembered selection (validated against live branches; gently falls back if occupied/deleted).
 * 3. Current / default branch using spawn (or main_dir when draft.useWorktree === false).
 */
export function resolveEffectiveBranchState(input: {
  branches: ProjectBranchesResponse | null | undefined;
  draftSelection: BranchSelection | null | undefined;
  remembered: BranchSelection | null | undefined;
  legacyUseWorktree: boolean;
  fallbackBranch: string | null;
}): EffectiveBranchState {
  const { branches, draftSelection, remembered, legacyUseWorktree, fallbackBranch } = input;

  if (draftSelection) {
    const check = validateBranchSelection(draftSelection, branches);
    return {
      selection: draftSelection,
      error: check.valid ? null : check.reason,
      isExplicitDraft: true,
    };
  }

  if (remembered) {
    const check = validateBranchSelection(remembered, branches);
    if (check.valid) {
      return {
        selection: remembered,
        error: null,
        isExplicitDraft: false,
      };
    }
  }

  const defaultBranchName =
    branches?.currentBranch ||
    branches?.defaultBranch ||
    branches?.local[0]?.name ||
    fallbackBranch;
  if (!defaultBranchName) {
    return { selection: null, error: null, isExplicitDraft: false };
  }

  return {
    selection: {
      branchMode: legacyUseWorktree ? "spawn" : "main_dir",
      branch: defaultBranchName,
      branchSource: "local",
    },
    error: null,
    isExplicitDraft: false,
  };
}

export function resolveEffectiveBranchSelection(input: {
  branches: ProjectBranchesResponse | null | undefined;
  draftSelection: BranchSelection | null | undefined;
  remembered: BranchSelection | null | undefined;
  legacyUseWorktree: boolean;
  fallbackBranch: string | null;
}): BranchSelection | null {
  return resolveEffectiveBranchState(input).selection;
}
