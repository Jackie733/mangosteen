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
  observeSnapshotIncrementalDiff,
  readGitCommitFile,
  resolveSnapshotParentHead,
  type ReadGitCommitFileResult,
} from "./git/diff.ts";
export {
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
  pushBranchToRemote,
  fetchRemoteBranch,
  listGitWorktrees,
  listProjectBranches,
  fetchProjectBranches,
  createLocalBranchFromRef,
  checkoutMainWorkspaceBranch,
  type GitWorktreeEntry,
} from "./git/branches.ts";
export {
  isAncestorCommit,
  hasMergeCommitsBetween,
  inspectMergeTreeConflict,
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
