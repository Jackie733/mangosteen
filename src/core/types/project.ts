import type { SCHEMA_VERSION } from "./shared.ts";

export type PrivacyMode = "local" | "tracked";

export const WORKSPACE_KINDS = ["project", "general"] as const;

export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export const GENERAL_WORKSPACE_ID = "__general__";

export const GENERAL_WORKSPACE_NAME = "通用会话";

export const OUTPUT_LANGUAGES = ["zh-CN", "en", "auto"] as const;

export type OutputLanguage = (typeof OUTPUT_LANGUAGES)[number];

export const PROJECT_SHELL_PREFERENCES = ["auto", "powershell", "git-bash", "cmd"] as const;

export type ProjectShellPreference = (typeof PROJECT_SHELL_PREFERENCES)[number];

export const GIT_REMOTE_PROVIDERS = ["github", "gitee"] as const;

export type GitRemoteProvider = (typeof GIT_REMOTE_PROVIDERS)[number];

export const HARNESS_IDS = ["codex", "agy", "acp"] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ModelTarget {
  harness: HarnessId;
  model: string;
  reasoningEffort?: ReasoningEffort;
}

export interface ProjectCheckCommand {
  id: string;
  name: string;
  command: string;
  /** Optional glob patterns (e.g. ["src/web/**"]); when set, skip unless a task changed file matches. */
  matchPaths?: string[];
}

export interface ProjectChecksConfig {
  commands: ProjectCheckCommand[];
  /** Stop executing subsequent checks in a run after the first failed/timed-out check. */
  failFast?: boolean;
}

export interface ProjectGitHubConfig {
  repo?: string;
  defaultBaseBranch?: string;
}

export interface ProjectWorktreeConfig {
  /** Default true for Git repos; tasks automatically allocate isolated worktrees on creation. */
  enabled?: boolean;
  /** Additional gitignored local files to copy into newly created worktrees (complements .worktreeinclude). */
  copyFiles?: string[];
  /** Optional shell command executed once inside a newly created worktree (e.g. offline install / CoW clone). */
  setupScript?: string;
  /** Optional shell command to start an interactive sandbox preview in codeRoot with PORT / MANGOSTEEN_PREVIEW_PORT / HOST=127.0.0.1 injected. */
  previewCommand?: string;
  /** Automatically recycle idle zero-change worktrees after this many hours (0 disables; defaults to 24). */
  autoCleanupIdleHours?: number;
}

export interface ProjectMetadata {
  schemaVersion: typeof SCHEMA_VERSION;
  projectId: string;
  kind?: WorkspaceKind;
  name: string;
  privacyMode: PrivacyMode;
  outputLanguage?: OutputLanguage;
  /** Optional Windows shell override for project checks, setup scripts, and preview commands. */
  shell?: ProjectShellPreference;
  checks?: ProjectChecksConfig;
  github?: ProjectGitHubConfig;
  worktree?: ProjectWorktreeConfig;
  createdAt: number;
  updatedAt: number;
}
