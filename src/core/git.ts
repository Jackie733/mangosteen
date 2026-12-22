export type { BaselineSnapshot, ChangedFile, CommitInfo, GitObservation } from "./types.ts";
export { resolveGitCommitEnv, resolveGitCommitEnvAsync } from "./git/commands.ts";
export {
  observeGitDirtyStatus,
  observeGitSnapshot,
  observeGitSnapshotWithEntries,
  inspectWorkingTreeForDelivery,
  computeCommitContentTreeFingerprint,
  computeSelectedFilesContentTreeFingerprint,
  captureWorkingTreeTreeOid,
} from "./git/snapshot.ts";
export {
  createEmptyGitObservation,
  detectOmittedDiffContent,
  observeCommitChanges,
  observeGitChanges,
  observeIncrementalDiff,
  readGitCommitFile,
  type ReadGitCommitFileResult,
} from "./git/diff.ts";
export {
  commitFilesInGit,
  countWipCommitsBetween,
  squashBranchCommitsToSingleCommit,
  getHeadCommitInfo,
  countCommitsBetween,
  listCommittedFilesBetween,
  listRecentCommitSubjects,
} from "./git/commits.ts";
export {
  getGitRemoteUrl,
  readCurrentGitBranch,
  resolveDefaultBaseBranch,
  createFeatureBranchAtHead,
  pushBranchToRemote,
  fetchRemoteBranch,
  resolveTargetMainRef,
  inspectRemoteBranchDivergence,
  fetchAndFastForwardBranch,
  listGitWorktrees,
  listProjectBranches,
  fetchProjectBranches,
  createLocalBranchFromRef,
  checkoutMainWorkspaceBranch,
  type GitWorktreeEntry,
  type TargetMainRefInfo,
} from "./git/branches.ts";
export {
  isAncestorCommit,
  hasMergeCommitsBetween,
  inspectMergeTreeConflict,
  extractMergeConflictContext,
  isBranchContentLanded,
  mergeIntoUncheckedOutBranch,
  type MergeTreeConflictResult,
  type UncheckedOutBranchMergeResult,
} from "./git/merge.ts";
export {
  captureGitSyncBaseline,
  computeDirtyOverlayHash,
  isPureGitSyncAfterTurn,
  type GitSyncBaseline,
} from "./git/sync_detect.ts";
