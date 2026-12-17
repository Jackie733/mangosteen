import { describe, expect, test } from "bun:test";
import type { ProjectBranchItem, ProjectBranchesResponse } from "../../src/core/types.ts";
import {
  resolveEffectiveBranchState,
  validateBranchSelection,
} from "../../src/web/stores/lastBranchStore.ts";

function makeBranch(overrides: Partial<ProjectBranchItem> & Pick<ProjectBranchItem, "name" | "source">): ProjectBranchItem {
  const refName =
    overrides.refName ??
    (overrides.source === "remote" ? `refs/remotes/origin/${overrides.name}` : `refs/heads/${overrides.name}`);
  return {
    name: overrides.name,
    refName,
    source: overrides.source,
    remoteName: overrides.source === "remote" ? "origin" : null,
    remoteOnly: overrides.remoteOnly,
    sameAsLocal: overrides.sameAsLocal,
    head: overrides.head ?? "1111111111111111111111111111111111111111",
    shortHead: overrides.shortHead ?? "11111111",
    subject: overrides.subject ?? "commit",
    committedAt: overrides.committedAt ?? 1_700_000_000_000,
    isCurrent: overrides.isCurrent ?? false,
    isDefault: overrides.isDefault ?? false,
    upstream: overrides.upstream ?? null,
    aheadRemote: overrides.aheadRemote ?? 0,
    behindRemote: overrides.behindRemote ?? 0,
    checkedOutIn: overrides.checkedOutIn ?? null,
    checkedOutPath: overrides.checkedOutPath ?? null,
    checkedOutTaskId: overrides.checkedOutTaskId ?? null,
    checkedOutTaskTitle: overrides.checkedOutTaskTitle ?? null,
  };
}

describe("F-5: lastBranchStore explicit selection preservation across refreshes", () => {
  test("preserves explicit remote selection origin/release/2.x after local and remote converge to same commit", () => {
    const convergedBranches: ProjectBranchesResponse = {
      isGitRepo: true,
      currentBranch: "main",
      defaultBranch: "main",
      mainDirty: false,
      mainDirtyFilesCount: 0,
      hasOriginRemote: true,
      local: [
        makeBranch({ name: "main", source: "local", isCurrent: true, isDefault: true, checkedOutIn: "main" }),
        makeBranch({ name: "release/2.x", source: "local", head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
      ],
      remote: [
        makeBranch({ name: "main", source: "remote", remoteOnly: false, sameAsLocal: true }),
        makeBranch({
          name: "release/2.x",
          source: "remote",
          remoteOnly: false,
          sameAsLocal: true,
          head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
      ],
    };

    const explicitDraft = { branchMode: "spawn" as const, branch: "release/2.x", branchSource: "remote" as const };
    const resolved = resolveEffectiveBranchState({
      branches: convergedBranches,
      draftSelection: explicitDraft,
      remembered: null,
      legacyUseWorktree: true,
      fallbackBranch: "main",
    });

    // Must keep exact origin/release/2.x selection with zero error instead of silently falling back to main.
    expect(resolved.selection).toEqual(explicitDraft);
    expect(resolved.error).toBeNull();
    expect(resolved.isExplicitDraft).toBe(true);
  });

  test("retains explicit draft selection and surfaces blocking error when branch disappears or becomes occupied", () => {
    const refreshedBranches: ProjectBranchesResponse = {
      isGitRepo: true,
      currentBranch: "main",
      defaultBranch: "main",
      mainDirty: false,
      mainDirtyFilesCount: 0,
      hasOriginRemote: true,
      local: [
        makeBranch({ name: "main", source: "local", isCurrent: true, isDefault: true, checkedOutIn: "main" }),
        makeBranch({
          name: "feat/pay",
          source: "local",
          checkedOutIn: "worktree",
          checkedOutTaskId: "task-111111",
          checkedOutTaskTitle: "支付重构",
        }),
      ],
      remote: [],
    };

    // Case 1: Explicitly chosen remote branch was deleted upstream -> keep selection & block with error.
    const missingRemote = resolveEffectiveBranchState({
      branches: refreshedBranches,
      draftSelection: { branchMode: "spawn", branch: "release/2.x", branchSource: "remote" },
      remembered: null,
      legacyUseWorktree: true,
      fallbackBranch: "main",
    });
    expect(missingRemote.selection).toEqual({ branchMode: "spawn", branch: "release/2.x", branchSource: "remote" });
    expect(missingRemote.error).toContain("origin/release/2.x");

    // Case 2: Explicitly chosen attach branch became occupied by another task -> keep selection & block with error.
    const occupiedAttach = resolveEffectiveBranchState({
      branches: refreshedBranches,
      draftSelection: { branchMode: "attach", branch: "feat/pay", branchSource: "local" },
      remembered: null,
      legacyUseWorktree: true,
      fallbackBranch: "main",
    });
    expect(occupiedAttach.selection).toEqual({ branchMode: "attach", branch: "feat/pay", branchSource: "local" });
    expect(occupiedAttach.error).toContain("支付重构");

    // Case 3: Remembered (non-explicit draft) stale preference still gently falls back to currentBranch.
    const staleRemembered = resolveEffectiveBranchState({
      branches: refreshedBranches,
      draftSelection: null,
      remembered: { branchMode: "attach", branch: "feat/pay", branchSource: "local" },
      legacyUseWorktree: true,
      fallbackBranch: "main",
    });
    expect(staleRemembered.selection).toEqual({ branchMode: "spawn", branch: "main", branchSource: "local" });
    expect(staleRemembered.error).toBeNull();

    expect(
      validateBranchSelection({ branchMode: "spawn", branch: "feat/pay", branchSource: "local" }, refreshedBranches).valid,
    ).toBe(true);
  });
});
