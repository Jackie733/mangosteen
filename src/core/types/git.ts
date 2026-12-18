import type { GitRemoteProvider, ModelTarget } from "./project.ts";

export interface BaselineSnapshot {
  head: string;
  dirty: boolean;
  fingerprint: string;
  capturedAt: number;
}

export interface ChangedFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
}

export interface CommitInfo {
  hash: string;
  shortHash: string;
  author: string;
  at: number;
  subject: string;
}

export type DiffEvidenceStatus = "captured" | "empty" | "unavailable";

export type DiffFilesScope = "baseline-relative" | "worktree" | "none";

export interface GitObservation {
  isGitRepo: boolean;
  head: string;
  fingerprint: string | null;
  dirty: boolean;
  files: ChangedFile[];
  filesScope: DiffFilesScope;
  diff: string;
  diffBytes: number;
  diffTruncated: boolean;
  diffStatus: DiffEvidenceStatus;
  diffReason: string | null;
  binaryFiles: string[];
  omittedFiles: string[];
  baselineRequested: string | null;
  baselineHead: string | null;
  baselineAvailable: boolean;
  commits: CommitInfo[];
  capturedAt: number;
}

export interface TaskDiffStats {
  additions: number;
  deletions: number;
  filesChanged: number;
}

export interface RemotePrLink {
  number: number;
  providerId?: number | null;
  url: string;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: "open" | "merged" | "closed";
  mergedAt?: number | null;
  mergeCommit?: string | null;
  headRefOid?: string | null;
  ciStatus?: "pending" | "success" | "failure" | "neutral" | null;
  ciFailedNames?: string[];
  lastSyncedAt: number;
}

export interface TaskPrLink extends RemotePrLink {
  provider: GitRemoteProvider;
  repo: string;
}

export interface TaskDeliveryState {
  deliveredAt: number;
  mode: "local_merge" | "pr" | "branch_commit";
  commitHash?: string;
  shortHash?: string;
  commitMessage?: string;
  targetBranch?: string;
  filesCount?: number;
  /** Deterministic content-tree hash captured at delivery time (preserves accurate post-close review staleness). */
  codeTreeHash?: string | null;
  pushedToRemote?: boolean;
  pushRemote?: string;
  pushedAt?: number;
  pushError?: string | null;
  pr?: TaskPrLink | null;
}

export interface ProjectBranchItem {
  name: string;
  refName: string;
  source: "local" | "remote";
  remoteName?: string | null;
  /** True for remote branches that have no matching local refs/heads/<name> yet. */
  remoteOnly?: boolean;
  /** True for remote branches whose tip OID currently matches local refs/heads/<name>. */
  sameAsLocal?: boolean;
  head: string;
  shortHead: string;
  subject: string;
  committedAt: number;
  isCurrent: boolean;
  isDefault: boolean;
  upstream: string | null;
  aheadRemote: number;
  behindRemote: number;
  checkedOutIn: "main" | "worktree" | null;
  checkedOutPath: string | null;
  checkedOutTaskId: string | null;
  checkedOutTaskTitle: string | null;
}

export interface ProjectBranchesResponse {
  isGitRepo: boolean;
  currentBranch: string | null;
  defaultBranch: string | null;
  mainDirty: boolean;
  mainDirtyFilesCount: number;
  hasOriginRemote: boolean;
  local: ProjectBranchItem[];
  remote: ProjectBranchItem[];
}

export interface DeliverySuggestRequest {
  /** Explicit model chosen in the delivery dialog; omit to use the recent conversation model. */
  target?: ModelTarget;
  /** Skip the fingerprint+model cache and force a fresh model call (regenerate button). */
  force?: boolean;
}

export interface DeliverySuggestResponse {
  subject: string;
  body: string;
  prBody: string;
  source: "model" | "fallback";
  model?: string;
  resolvedTarget?: ModelTarget;
  fingerprint: string | null;
  reason?: string;
}

export interface CascadeSyncItemResult {
  taskId: string;
  status: "synced" | "up_to_date" | "drifted" | "conflict" | "error";
  behindCount: number;
  error?: string;
}
