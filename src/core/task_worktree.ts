import { computeCommitContentTreeFingerprint } from "./git.ts";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { atomicWriteBuffer, atomicWriteFile, canonicalRoot, readBoundedText, resolveSafePath } from "./fs.ts";
import { killChildProcessTree } from "./process_tree.ts";
import { resolveExecutionShell } from "./shell.ts";
import {
  ensureGeneralTaskScratchDir,
  generalTaskScratchDirPath,
  isGeneralWorkspace,
  isGeneralWorkspaceMeta,
  resolveHubBaseDir,
  resolveValidatedTaskScratchDir,
} from "./general_workspace.ts";
import {
  captureWorkingTreeTreeOid,
  checkoutMainWorkspaceBranch,
  countCommitsBetween,
  inspectMergeTreeConflict,
  isAncestorCommit,
  isBranchContentLanded,
  listGitWorktrees,
  observeGitSnapshot,
  observeGitSnapshotWithEntries,
  readCurrentGitBranch,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  resolveGitCommitEnvAsync,
} from "./git.ts";
import { execGit, isExcludedGitPath, revParseCommit } from "./git/commands.ts";
import { buildSanitizedChildEnv } from "../hub/env_sanitizer.ts";
import {
  readProjectMetaOrNull,
  readTaskIndex,
  readTaskState,
  updateTaskIndexDiffStats,
} from "./task_store.ts";
import { updateTaskMeta } from "./task_engine.ts";
import type {
  BranchRefSource,
  CascadeSyncItemResult,
  CommitInfo,
  ProjectMetadata,
  TaskState,
  TaskBranchMode,
  TaskDiffStats,
  TaskRewindAffectedFile,
  TaskWorktreeState,
} from "./types.ts";
import { assertTaskId, sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "./validate.ts";

const MAX_COPY_FILES = 64;
const MAX_COPY_FILE_BYTES = 2 * 1024 * 1024;
const WORKTREE_SETUP_TIMEOUT_MS = 5 * 60_000;

export interface TaskWorktreeInspection {
  exists: boolean;
  isGitRepo: boolean;
  codeRoot: string;
  branch: string | null;
  head: string | null;
  baseHead: string | null;
  /** Current tip commit hash of the base branch (e.g. local main), null if unavailable. */
  currentBaseBranchHead: string | null;
  codeTreeHash: string | null;
  dirty: boolean;
  aheadCommits: number;
  /** Commits the base branch has advanced beyond this worktree's merge-base. */
  behindCommits: number;
  hasUnsavedWork: boolean;
  diffStats: TaskDiffStats;
  changedFiles?: string[];
}

export interface WorktreeFileOverlap {
  taskId: string;
  taskTitle: string;
  files: string[];
}

export function taskWorktreesRootDir(): string {
  return path.join(resolveHubBaseDir(), "worktrees");
}

export function projectWorktreeDir(projectRoot: string, taskId: string): string {
  const projHash = createHash("sha256").update(canonicalRoot(projectRoot)).digest("hex").slice(0, 12);
  return path.join(taskWorktreesRootDir(), projHash, taskId);
}

function isGitRepoDir(dir: string): boolean {
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function isGitRepoDirAsync(dir: string): Promise<boolean> {
  try {
    const res = await execGit(dir, ["rev-parse", "--is-inside-work-tree"]);
    return res.code === 0;
  } catch {
    return false;
  }
}

function gitRun(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString("utf8")
    .trim();
}

function collectIncludeFileSpecs(base: string, projectMeta: ProjectMetadata | null): string[] {
  const specs: string[] = [];
  const includeFile = path.join(base, ".worktreeinclude");
  if (fs.existsSync(includeFile)) {
    try {
      const stat = fs.lstatSync(includeFile);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        for (const rawLine of readBoundedText(includeFile, 64 * 1024).split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line && !line.startsWith("#")) specs.push(line);
        }
      }
    } catch {
      // Ignore unreadable .worktreeinclude.
    }
  }
  for (const entry of projectMeta?.worktree?.copyFiles ?? []) {
    const trimmed = entry.trim();
    if (trimmed) specs.push(trimmed);
  }
  return Array.from(new Set(specs)).slice(0, MAX_COPY_FILES);
}

async function copyGitIgnoredConfigsAsync(base: string, wtPath: string, projectMeta: ProjectMetadata | null): Promise<string[]> {
  const specs = collectIncludeFileSpecs(base, projectMeta);
  if (specs.length === 0) return [];
  const candidates: string[] = [];
  for (const spec of specs) {
    const rel = spec.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!rel || rel.includes("..") || rel.startsWith(".git") || rel.startsWith(".mangosteen")) continue;
    try {
      const full = resolveSafePath(base, rel);
      if (!fs.existsSync(full)) continue;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_COPY_FILE_BYTES) continue;
      candidates.push(rel);
    } catch {
      // Skip invalid paths.
    }
  }
  if (candidates.length === 0) return [];

  let ignored = new Set<string>();
  try {
    const res = await execGit(base, ["check-ignore", "--stdin", "-z"], 10_000, `${candidates.join("\0")}\0`);
    const text = res.stdout.toString("utf8");
    if (text) {
      ignored = new Set(text.split("\0").filter(Boolean));
    }
  } catch {
    // Ignore check-ignore failures.
  }

  const copied: string[] = [];
  for (const rel of candidates) {
    if (!ignored.has(rel)) continue;
    try {
      const src = resolveSafePath(base, rel);
      const dest = resolveSafePath(wtPath, rel);
      atomicWriteBuffer(dest, fs.readFileSync(src));
      copied.push(rel);
    } catch {
      // Best-effort config copy.
    }
  }
  return copied;
}

async function runSetupScript(
  wtPath: string,
  projectRoot: string,
  script: string,
  shellPreference?: ProjectMetadata["shell"],
): Promise<{ status: "ok" | "failed"; error?: string }> {
  return new Promise((resolve) => {
    const shell = resolveExecutionShell(script, { preference: shellPreference });
    const child = spawn(shell.command, shell.args, {
      cwd: wtPath,
      env: buildSanitizedChildEnv({
        purpose: "setup",
        overrides: {
          MANGOSTEEN_PROJECT_ROOT: projectRoot,
          MANGOSTEEN_WORKTREE_PATH: wtPath,
        },
      }),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length < 16_000) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChildProcessTree(child, { graceMs: 1_000 });
    }, WORKTREE_SETUP_TIMEOUT_MS);

    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        resolve({ status: "ok" });
      } else {
        const clean = sanitizeOutput(output.trim(), 2000).text;
        resolve({
          status: "failed",
          error: timedOut ? "Worktree 初始化脚本执行超时" : clean || `setupScript exited with code ${code ?? -1}`,
        });
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ status: "failed", error: err.message });
    });
  });
}

async function ensureLocalWorktreeExcludeAsync(wtPath: string): Promise<void> {
  try {
    const res = await execGit(wtPath, ["rev-parse", "--git-dir"]);
    if (res.code !== 0) return;
    const gitDir = res.stdout.toString("utf8").trim();
    if (!gitDir) return;
    const resolved = path.isAbsolute(gitDir) ? gitDir : path.resolve(wtPath, gitDir);
    const excludePath = path.join(resolved, "info", "exclude");
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const additions: string[] = [];
    if (!lines.includes("/.mangosteen/") && !lines.includes(".mangosteen/")) additions.push("/.mangosteen/");
    if (!lines.includes("/.omp/mangosteen/")) additions.push("/.omp/mangosteen/");
    if (additions.length > 0) {
      const next = `${existing}${existing.endsWith("\n") || existing.length === 0 ? "" : "\n"}${additions.join("\n")}\n`;
      atomicWriteFile(excludePath, next);
    }
  } catch {
    // Non-fatal.
  }
}

export function resolveTaskCodeRoot(
  projectRoot: string,
  worktree: TaskWorktreeState,
  taskId?: string,
  opts: { createScratch?: boolean } = {},
): string {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) && taskId) {
    if (opts.createScratch) {
      return ensureGeneralTaskScratchDir(taskId);
    }
    return resolveValidatedTaskScratchDir(taskId) ?? generalTaskScratchDirPath(taskId);
  }
  if (worktree.enabled && worktree.path && fs.existsSync(worktree.path)) {
    return canonicalRoot(worktree.path);
  }
  return base;
}

export function resolveTaskBranchMode(wt: TaskWorktreeState): TaskBranchMode {
  if (wt.branchMode === "spawn" || wt.branchMode === "attach" || wt.branchMode === "main_dir") {
    return wt.branchMode;
  }
  return wt.enabled ? "spawn" : "main_dir";
}

/**
 * Dual guardrail determining whether a task's Git branch ref is ephemeral and owned exclusively
 * by this task (safe for `git branch -D` on close/merge/recycle).
 * Attach and main_dir branches ALWAYS return false so user-owned branches are never auto-deleted.
 */
export function isTaskOwnedEphemeralBranch(wt: TaskWorktreeState): boolean {
  if (!wt.branch) return false;
  const mode = resolveTaskBranchMode(wt);
  if (mode === "attach" || mode === "main_dir") return false;
  if (wt.branchOwned === false) return false;
  if (wt.branchOwned === true) return true;
  return /^task\/[A-Za-z0-9._-]+$/.test(wt.branch);
}

interface ResolvedStrictBaseRef {
  branchName: string;
  fullRefName: string | null;
  oid: string;
}

async function resolveStrictBaseRefForSpawn(
  base: string,
  projectMeta: ProjectMetadata | null,
  opts: { branch?: string; branchSource?: BranchRefSource; baseBranch?: string; baseRef?: string; remote?: string },
): Promise<ResolvedStrictBaseRef | null> {
  const safeRemote = validateGitRemoteName(opts.remote?.trim() || "origin");

  // 1. Exact ref replay (e.g. remounting a recycled worktree with persisted baseRef).
  if (opts.baseRef?.trim()) {
    const exactRef = opts.baseRef.trim();
    const oid = await revParseCommit(base, exactRef);
    if (oid) {
      const derivedName =
        opts.baseBranch?.trim() ||
        opts.branch?.trim() ||
        exactRef.replace(/^refs\/heads\//, "").replace(new RegExp(`^refs/remotes/${safeRemote}/`), "");
      return { branchName: derivedName, fullRefName: exactRef, oid };
    }
  }

  // 2. Explicitly requested branch: strictly faithful to local vs remote ref (Strategy A).
  const explicitBranchRaw = opts.branch?.trim() || opts.baseBranch?.trim() || "";
  if (explicitBranchRaw) {
    const safeBranch = validateGitBranchName(explicitBranchRaw);
    if (opts.branchSource === "remote") {
      const fullRef = `refs/remotes/${safeRemote}/${safeBranch}`;
      const oid = await revParseCommit(base, fullRef);
      if (!oid) {
        throw new MangosteenError("not_found", `未找到远端分支 ${safeRemote}/${safeBranch}`);
      }
      return { branchName: safeBranch, fullRefName: fullRef, oid };
    }
    if (opts.branchSource === "local") {
      const fullRef = `refs/heads/${safeBranch}`;
      const oid = await revParseCommit(base, fullRef);
      if (!oid) {
        throw new MangosteenError("not_found", `未找到本地分支 ${safeBranch}`);
      }
      return { branchName: safeBranch, fullRefName: fullRef, oid };
    }
    // Back-compat when only baseBranch string was provided without explicit source.
    const localRef = `refs/heads/${safeBranch}`;
    const localOid = await revParseCommit(base, localRef);
    if (localOid) {
      return { branchName: safeBranch, fullRefName: localRef, oid: localOid };
    }
    const remoteRef = `refs/remotes/${safeRemote}/${safeBranch}`;
    const remoteOid = await revParseCommit(base, remoteRef);
    if (remoteOid) {
      return { branchName: safeBranch, fullRefName: remoteRef, oid: remoteOid };
    }
    throw new MangosteenError("not_found", `未找到指定的基线分支 ${safeBranch}`);
  }

  // 3. Implicit default: prefer main checkout's current branch, then configured/default branch, then HEAD.
  const currentBranch = await readCurrentGitBranch(base);
  if (currentBranch) {
    const curRef = `refs/heads/${currentBranch}`;
    const curOid = await revParseCommit(base, curRef);
    if (curOid) {
      return { branchName: currentBranch, fullRefName: curRef, oid: curOid };
    }
  }

  const fallbackBranch =
    projectMeta?.github?.defaultBaseBranch?.trim() ||
    (await resolveDefaultBaseBranch(base, safeRemote)) ||
    "main";
  const localFallbackRef = `refs/heads/${fallbackBranch}`;
  const localFallbackOid = await revParseCommit(base, localFallbackRef);
  if (localFallbackOid) {
    return { branchName: fallbackBranch, fullRefName: localFallbackRef, oid: localFallbackOid };
  }
  const remoteFallbackRef = `refs/remotes/${safeRemote}/${fallbackBranch}`;
  const remoteFallbackOid = await revParseCommit(base, remoteFallbackRef);
  if (remoteFallbackOid) {
    return { branchName: fallbackBranch, fullRefName: remoteFallbackRef, oid: remoteFallbackOid };
  }

  const headOid = await revParseCommit(base, "HEAD");
  if (!headOid) return null;
  return { branchName: fallbackBranch, fullRefName: null, oid: headOid };
}

/**
 * Provisions a dedicated Git worktree for a task (called directly on task creation,
 * or transparently when remounting an idle-recycled worktree).
 * Supports both:
 * - `spawn` (default): creates isolated `task/<shortId>` branch from the exact chosen ref.
 * - `attach`: checks out an existing user branch directly into an isolated worktree without owning its ref.
 */
export async function createTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: {
    branchMode?: "spawn" | "attach";
    branch?: string;
    branchSource?: BranchRefSource;
    baseBranch?: string;
    baseRef?: string;
    remote?: string;
    ignoreSetupFailure?: boolean;
    skipSetup?: boolean;
  } = {},
): Promise<TaskWorktreeState> {
  assertTaskId(taskId);
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMetaOrNull(base);
  const worktreeEnabled = !isGeneralWorkspaceMeta(projectMeta) && projectMeta?.worktree?.enabled !== false;

  if (!worktreeEnabled || !(await isGitRepoDirAsync(base))) {
    const fallback: TaskWorktreeState = {
      enabled: false,
      branchMode: "main_dir",
      branchOwned: false,
      path: null,
      branch: null,
      baseBranch: null,
      baseRef: null,
      baseHead: null,
    };
    await updateTaskMeta(base, taskId, { worktree: fallback });
    return fallback;
  }

  const mode: "spawn" | "attach" = opts.branchMode === "attach" ? "attach" : "spawn";
  const safeRemote = validateGitRemoteName(opts.remote?.trim() || "origin");
  const wtPath = projectWorktreeDir(base, taskId);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const canonicalWtPath = path.join(canonicalRoot(path.dirname(wtPath)), path.basename(wtPath));

  // Serialize creation + setup per worktree BEFORE any destructive directory preparation
  // (matching `cleanupTaskWorktree`'s `wt -> base` lock order). Hold the project-wide `base`
  // write lock ONLY for Git worktree creation/pruning so long setup scripts never stall other tasks.
  return withCodeRootLock(canonicalWtPath, "write", { kind: "worktree:create", taskId }, async () => {
    const created = await withCodeRootLock(base, "write", { kind: "worktree:create", taskId }, async () => {
      const prepareTargetDir = async () => {
        if (fs.existsSync(wtPath)) {
          const rmRes = await execGit(base, ["worktree", "remove", "--force", wtPath], 30_000).catch(() => null);
          if (!rmRes || rmRes.code !== 0) {
            fs.rmSync(wtPath, { recursive: true, force: true });
          }
        }
        await execGit(base, ["worktree", "prune"], 15_000).catch(() => {});
      };

    const commitEnv = await resolveGitCommitEnvAsync(base);

    if (mode === "attach") {
      const targetBranchRaw = opts.branch?.trim() || "";
      if (!targetBranchRaw) {
        throw new MangosteenError("invalid_input", "续写已有分支模式必须指定目标分支名");
      }
      const targetBranch = validateGitBranchName(targetBranchRaw);
      const source: BranchRefSource = opts.branchSource === "remote" ? "remote" : "local";

      // Check Git single-checkout constraint across main repo and existing active worktrees.
      const worktrees = await listGitWorktrees(base, { strict: true });
      const occupant = worktrees.find(
        (w) => !(w.prunable && w.missing) && w.branch === targetBranch && w.path !== canonicalWtPath,
      );
      if (occupant) {
        if (occupant.isMain) {
          throw new MangosteenError(
            "conflict",
            `分支 ${targetBranch} 当前正在项目主目录中检出，无法同时在独立 Worktree 挂载；建议改用「主目录直跑」或「新建 Worktree」模式`,
          );
        }
        throw new MangosteenError(
          "conflict",
          `分支 ${targetBranch} 已被其他 Worktree（${occupant.path}）占用，无法重复挂载；可前往对应任务继续或使用「新建 Worktree」派生子分支`,
        );
      }

      const localTip = await revParseCommit(base, `refs/heads/${targetBranch}`);
      if (source === "remote") {
        if (localTip) {
          throw new MangosteenError(
            "revision_conflict",
            `本地已存在同名分支 ${targetBranch}，无法直接从 ${safeRemote}/${targetBranch} 创建同名续写分支；请选择本地分支续写，或使用「新建 Worktree」`,
          );
        }
        const remoteRef = `refs/remotes/${safeRemote}/${targetBranch}`;
        const remoteTip = await revParseCommit(base, remoteRef);
        if (!remoteTip) {
          throw new MangosteenError("not_found", `未找到远端分支 ${safeRemote}/${targetBranch}`);
        }
        await prepareTargetDir();
        const addRes = await execGit(
          base,
          ["worktree", "add", "--track", "-b", targetBranch, wtPath, remoteRef],
          60_000,
          undefined,
          commitEnv,
        );
        if (addRes.code !== 0) {
          const msg = addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim() || `exit ${addRes.code}`;
          throw new MangosteenError("execution_failed", `挂载远端分支 ${targetBranch} 失败: ${sanitizeOutput(msg, 600).text}`);
        }
      } else {
        if (!localTip) {
          throw new MangosteenError("not_found", `本地分支 ${targetBranch} 不存在，无法续写`);
        }
        await prepareTargetDir();
        const addRes = await execGit(base, ["worktree", "add", wtPath, targetBranch], 60_000, undefined, commitEnv);
        if (addRes.code !== 0) {
          const msg = addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim() || `exit ${addRes.code}`;
          throw new MangosteenError("execution_failed", `挂载已有分支 ${targetBranch} 失败: ${sanitizeOutput(msg, 600).text}`);
        }
      }

      const mountedHead = (await revParseCommit(wtPath, "HEAD")) ?? "";
      const defaultBranch =
        projectMeta?.github?.defaultBaseBranch?.trim() ||
        (await resolveDefaultBaseBranch(base, safeRemote)) ||
        null;
      const upstreamBaseBranch =
        opts.baseBranch?.trim() && opts.baseBranch.trim() !== targetBranch
          ? validateGitBranchName(opts.baseBranch.trim())
          : defaultBranch && defaultBranch !== targetBranch
            ? defaultBranch
            : null;
      let upstreamBaseRef: string | null = null;
      if (upstreamBaseBranch) {
        if (await revParseCommit(base, `refs/heads/${upstreamBaseBranch}`)) {
          upstreamBaseRef = `refs/heads/${upstreamBaseBranch}`;
        } else if (await revParseCommit(base, `refs/remotes/${safeRemote}/${upstreamBaseBranch}`)) {
          upstreamBaseRef = `refs/remotes/${safeRemote}/${upstreamBaseBranch}`;
        }
      }

      await ensureLocalWorktreeExcludeAsync(wtPath);
      const existingTask = readTaskState(base, taskId);
      const effectiveBaseHead =
        existingTask.worktree.branchMode === "attach" &&
        existingTask.worktree.branch === targetBranch &&
        existingTask.worktree.baseHead
          ? existingTask.worktree.baseHead
          : mountedHead;

      return {
        kind: "mounted" as const,
        wtPath,
        baseState: {
          enabled: true,
          branchMode: "attach" as const,
          branchOwned: false,
          path: canonicalRoot(wtPath),
          branch: targetBranch,
          baseBranch: upstreamBaseBranch,
          baseRef: upstreamBaseRef,
          baseHead: effectiveBaseHead,
          recycledAt: undefined,
        },
      };
    }

    // Spawn mode: strictly resolve chosen baseline ref and create isolated `task/<shortId>` branch.
    const resolved = await resolveStrictBaseRefForSpawn(base, projectMeta, opts);
    if (!resolved) {
      const fallbackBranch =
        opts.branch?.trim() ||
        opts.baseBranch?.trim() ||
        (await resolveDefaultBaseBranch(base, safeRemote)) ||
        "main";
      const fallback: TaskWorktreeState = {
        enabled: false,
        branchMode: "main_dir",
        branchOwned: false,
        path: null,
        branch: null,
        baseBranch: fallbackBranch,
        baseRef: null,
        baseHead: null,
      };
      await updateTaskMeta(base, taskId, { worktree: fallback });
      return { kind: "fallback" as const, state: fallback };
    }

    const baseBranch = resolved.branchName;
    const baseRef = resolved.fullRefName;
    const baseHead = resolved.oid;

    const shortId = taskId.replace(/^task-/, "");
    const branch = `task/${shortId}`;

    await prepareTargetDir();

    const branchExists = Boolean(await revParseCommit(base, `refs/heads/${branch}`));
    const addRes = branchExists
      ? await execGit(base, ["worktree", "add", wtPath, branch], 60_000, undefined, commitEnv)
      : await execGit(base, ["worktree", "add", "-b", branch, wtPath, baseHead], 60_000, undefined, commitEnv);
    if (addRes.code !== 0) {
      const msg = addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim() || `exit ${addRes.code}`;
      throw new MangosteenError("execution_failed", `创建 Worktree 失败: ${sanitizeOutput(msg, 600).text}`);
    }

    await ensureLocalWorktreeExcludeAsync(wtPath);
    return {
      kind: "mounted" as const,
      wtPath,
      baseState: {
        enabled: true,
        branchMode: "spawn" as const,
        branchOwned: true,
        path: canonicalRoot(wtPath),
        branch,
        baseBranch,
        baseRef,
        baseHead,
        recycledAt: undefined,
      },
    };
  });

    if (created.kind === "fallback") {
      return created.state;
    }

    // Project-wide `base` lock is released; continue config copy & setup under the outer `canonicalWtPath` write lock.
    const { baseState } = created;
    if (opts.skipSetup) {
      const pending: TaskWorktreeState = { ...baseState, setupStatus: "pending" };
      await updateTaskMeta(base, taskId, { worktree: pending });
      return pending;
    }
    return initializeWorktree(base, taskId, baseState, projectMeta);
  });
}

async function initializeWorktree(
  base: string, taskId: string, baseState: TaskWorktreeState, projectMeta: ProjectMetadata | null,
) {
  const wtPath = baseState.path!;
  const copiedFiles = await copyGitIgnoredConfigsAsync(base, wtPath, projectMeta);

  let setupStatus: "ok" | "failed" | "skipped" = "skipped";
  let setupError: string | undefined;
  const setupScript = projectMeta?.worktree?.setupScript?.trim();
  if (setupScript) {
    const res = await runSetupScript(wtPath, base, setupScript, projectMeta?.shell);
    setupStatus = res.status;
    setupError = res.error;
  }

  const wtState: TaskWorktreeState = {
    ...baseState,
    setupStatus,
    ...(setupError ? { setupError } : {}),
    ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
  };
  await updateTaskMeta(base, taskId, { worktree: wtState });
  return wtState;
}

const inFlightWorktreeMounts = new Map<
  string,
  Promise<{ codeRoot: string; worktree: TaskWorktreeState; remounted: boolean }>
>();

/**
 * Ensures a task's worktree is physically mounted before running an agent turn.
 * If the worktree was previously recycled because it was idle with zero changes,
 * this transparently remounts a fresh worktree at the latest main HEAD.
 */
export async function ensureTaskWorktreeMounted(
  projectRoot: string,
  taskId: string,
  opts: { activeTaskIds?: ReadonlySet<string>; skipSetup?: boolean } = {},
): Promise<{
  codeRoot: string;
  worktree: TaskWorktreeState;
  remounted: boolean;
}> {
  const base = canonicalRoot(projectRoot);
  const state = readTaskState(base, taskId);
  if (isGeneralWorkspace(base)) {
    const scratchDir = ensureGeneralTaskScratchDir(taskId);
    return { codeRoot: scratchDir, worktree: state.worktree, remounted: false };
  }
  if (!state.worktree.enabled) {
    // Guard main_dir tasks against silent execution on a different branch after another task
    // or manual action switched the primary checkout.
    const expectedBranch = state.worktree.branch?.trim() || null;
    if (expectedBranch && (await isGitRepoDirAsync(base))) {
      const currentBranch = await readCurrentGitBranch(base);
      if (currentBranch !== expectedBranch) {
        const hasOtherActiveMainDirTask = Boolean(
          opts.activeTaskIds &&
            opts.activeTaskIds.size > 0 &&
            readTaskIndex(base).tasks.some(
              (t) => t.id !== taskId && opts.activeTaskIds!.has(t.id) && !t.worktreePath,
            ),
        );
        const hasLocalBranch = Boolean(await revParseCommit(base, `refs/heads/${expectedBranch}`));
        const hasRemoteBranch = !hasLocalBranch
          ? Boolean(await revParseCommit(base, `refs/remotes/origin/${expectedBranch}`))
          : false;
        await checkoutMainWorkspaceBranch(base, {
          branch: expectedBranch,
          source: hasLocalBranch ? "local" : hasRemoteBranch ? "remote" : "local",
          hasActiveMainDirTask: hasOtherActiveMainDirTask,
        });
      }
    }
    return { codeRoot: base, worktree: state.worktree, remounted: false };
  }
  if (state.worktree.path && fs.existsSync(state.worktree.path)) {
    const codeRoot = canonicalRoot(state.worktree.path);
    if (!opts.skipSetup && state.worktree.setupStatus === "pending") {
      return withCodeRootLock(codeRoot, "write", { kind: "worktree:create", taskId }, async () => {
        const { worktree } = readTaskState(base, taskId);
        if (worktree.path !== state.worktree.path) throw new MangosteenError("conflict", "任务工作树已变更");
        const ready = worktree.setupStatus === "pending"
          ? await initializeWorktree(base, taskId, worktree, readProjectMetaOrNull(base)) : worktree;
        return { codeRoot, worktree: ready, remounted: false };
      });
    }
    return { codeRoot, worktree: state.worktree, remounted: false };
  }
  if (state.status === "closed") {
    throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再挂载 Worktree");
  }
  const mountKey = `${base}::${taskId}`;
  const existingMount = inFlightWorktreeMounts.get(mountKey);
  if (existingMount) {
    const result = await existingMount;
    return !opts.skipSetup && result.worktree.setupStatus === "pending"
      ? ensureTaskWorktreeMounted(base, taskId, opts) : result;
  }
  const mountPromise = (async () => {
    const branchMode = resolveTaskBranchMode(state.worktree);
    let attachSource: BranchRefSource = "local";
    if (branchMode === "attach" && state.worktree.branch) {
      const hasLocal = Boolean(await revParseCommit(base, `refs/heads/${state.worktree.branch}`));
      if (!hasLocal && (await revParseCommit(base, `refs/remotes/origin/${state.worktree.branch}`))) {
        attachSource = "remote";
      }
    }
    const remountedState = await createTaskWorktree(
      base,
      taskId,
      branchMode === "attach"
        ? {
            skipSetup: opts.skipSetup,
            branchMode: "attach",
            branch: state.worktree.branch ?? undefined,
            branchSource: attachSource,
            baseBranch: state.worktree.baseBranch ?? undefined,
          }
        : {
            skipSetup: opts.skipSetup,
            branchMode: "spawn",
            baseBranch: state.worktree.baseBranch ?? undefined,
            baseRef: state.worktree.baseRef ?? undefined,
          },
    );
    return {
      codeRoot: resolveTaskCodeRoot(base, remountedState),
      worktree: remountedState,
      remounted: true,
    };
  })().finally(() => {
    if (inFlightWorktreeMounts.get(mountKey) === mountPromise) {
      inFlightWorktreeMounts.delete(mountKey);
    }
  });
  inFlightWorktreeMounts.set(mountKey, mountPromise);
  return mountPromise;
}

export async function parseGitNumstatAsync(
  codeRoot: string,
  baseHead: string | null,
): Promise<{ diffStats: TaskDiffStats; changedFiles: string[] }> {
  let additions = 0;
  let deletions = 0;
  const touched = new Set<string>();
  const numstatArgs = baseHead
    ? ["diff", "--numstat", baseHead, "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]
    : ["diff", "--numstat", "HEAD", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"];
  const untrackedArgs = [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
    ":(exclude).mangosteen",
    ":(exclude).omp/mangosteen",
  ];

  const [numstatRes, untrackedRes] = await Promise.all([
    execGit(codeRoot, numstatArgs).catch(() => null),
    execGit(codeRoot, untrackedArgs).catch(() => null),
  ]);

  if (numstatRes && numstatRes.code === 0) {
    const out = numstatRes.stdout.toString("utf8");
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addStr, delStr, ...rest] = line.split("\t");
      const filePath = rest.join("\t").trim();
      if (filePath) touched.add(filePath);
      const a = Number(addStr);
      const d = Number(delStr);
      if (Number.isFinite(a)) additions += a;
      if (Number.isFinite(d)) deletions += d;
    }
  }

  if (untrackedRes && untrackedRes.code === 0) {
    const untracked = untrackedRes.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"));
    for (const rel of untracked) {
      touched.add(rel);
      try {
        const full = path.join(codeRoot, rel);
        const st = await fs.promises.lstat(full);
        if (st.isFile() && st.size <= 512 * 1024) {
          const buf = await fs.promises.readFile(full);
          if (!buf.includes(0)) {
            const lines = buf.toString("utf8").split("\n").length;
            additions += lines;
          }
        }
      } catch {
        // Ignore single untracked read failure.
      }
    }
  }

  return {
    diffStats: { additions, deletions, filesChanged: touched.size },
    changedFiles: Array.from(touched).sort(),
  };
}

function matchesDeclaredBaseBranch(baseRef: string, baseBranch: string): boolean {
  if (baseRef === `refs/heads/${baseBranch}`) return true;
  if (baseRef.startsWith("refs/remotes/") && baseRef.endsWith(`/${baseBranch}`)) {
    const rest = baseRef.slice("refs/remotes/".length);
    const slashIdx = rest.indexOf("/");
    return slashIdx > 0 && rest.slice(slashIdx + 1) === baseBranch;
  }
  return false;
}

function candidateBaseRefs(worktree: TaskWorktreeState): string[] {
  const refs: string[] = [];
  const trimmedRef = worktree.baseRef?.trim() || "";
  const trimmedBranch = worktree.baseBranch?.trim() || "";
  if (trimmedRef && (!trimmedBranch || matchesDeclaredBaseBranch(trimmedRef, trimmedBranch))) {
    refs.push(trimmedRef);
  }
  if (trimmedBranch) {
    const localRef = `refs/heads/${trimmedBranch}`;
    const remoteRef = `refs/remotes/origin/${trimmedBranch}`;
    if (!refs.includes(localRef)) refs.push(localRef);
    if (!refs.includes(remoteRef)) refs.push(remoteRef);
  }
  return refs;
}

/** Compare with incorporated upstream, not the task's creation commit (sync fallback for low-frequency sync callers). */
function taskComparisonBase(codeRoot: string, worktree: TaskWorktreeState): string | null {
  if (resolveTaskBranchMode(worktree) === "attach") {
    return worktree.baseHead;
  }
  for (const ref of candidateBaseRefs(worktree)) {
    try {
      const hash = execFileSync("git", ["merge-base", "HEAD", ref], {
        cwd: codeRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (hash) return hash;
    } catch {
      // Try next fallback ref.
    }
  }
  return worktree.baseHead;
}

/** Compare with incorporated upstream, not the task's creation commit. */
export async function taskComparisonBaseAsync(codeRoot: string, worktree: TaskWorktreeState): Promise<string | null> {
  if (resolveTaskBranchMode(worktree) === "attach") {
    return worktree.baseHead;
  }
  for (const ref of candidateBaseRefs(worktree)) {
    try {
      const res = await execGit(codeRoot, ["merge-base", "HEAD", ref]);
      const hash = res.code === 0 ? res.stdout.toString("utf8").trim() : "";
      if (hash) return hash;
    } catch {
      // Try next fallback ref.
    }
  }
  return worktree.baseHead;
}

/**
 * Resolve the current tip commit hash of the task's declared base branch/ref.
 * When a task explicitly declares `baseBranch` / `baseRef`, never silently fall back to an unrelated
 * checked-out main repo `HEAD` if that branch cannot be resolved.
 */
export async function resolveBaseBranchTipAsync(
  projectRoot: string,
  baseBranch?: string | null,
  baseRef?: string | null,
): Promise<string | null> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return null;
  const trimmedRef = baseRef?.trim() || "";
  const trimmedBranch = baseBranch?.trim() || "";
  if (trimmedRef || trimmedBranch) {
    const candidates: string[] = [];
    if (trimmedRef && (!trimmedBranch || matchesDeclaredBaseBranch(trimmedRef, trimmedBranch))) {
      candidates.push(trimmedRef);
    }
    if (trimmedBranch) {
      const localRef = `refs/heads/${trimmedBranch}`;
      const remoteRef = `refs/remotes/origin/${trimmedBranch}`;
      if (!candidates.includes(localRef)) candidates.push(localRef);
      if (!candidates.includes(remoteRef)) candidates.push(remoteRef);
    }
    for (const ref of candidates) {
      const oid = await revParseCommit(base, ref);
      if (oid) return oid;
    }
    return null;
  }
  return revParseCommit(base, "HEAD");
}

/** Lists repository-relative files modified on the base branch between `fromHead` and `toHead`. */
export async function listUpstreamChangedFiles(
  projectRoot: string,
  fromHead: string,
  toHead: string,
  maxFiles = 20,
): Promise<string[]> {
  if (!fromHead || !toHead || fromHead === toHead) return [];
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return [];
  try {
    const res = await execGit(base, ["diff", "--name-only", `${fromHead}..${toHead}`]);
    if (res.code !== 0) return [];
    const out: string[] = [];
    for (const rawLine of res.stdout.toString("utf8").split(/\r?\n/)) {
      const file = rawLine.trim();
      if (!file) continue;
      out.push(file);
      if (out.length >= maxFiles) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function inspectTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: { syncIndex?: boolean; fresh?: boolean } = {},
): Promise<TaskWorktreeInspection> {
  const base = canonicalRoot(projectRoot);
  const state = readTaskState(base, taskId);
  if (isGeneralWorkspace(base)) {
    return {
      exists: false,
      isGitRepo: false,
      codeRoot: resolveTaskCodeRoot(base, state.worktree, taskId),
      branch: null,
      head: null,
      baseHead: null,
      currentBaseBranchHead: null,
      codeTreeHash: null,
      dirty: false,
      aheadCommits: 0,
      behindCommits: 0,
      hasUnsavedWork: false,
      diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
      changedFiles: [],
    };
  }
  const wt = state.worktree;
  const exists = Boolean(wt.enabled && wt.path && fs.existsSync(wt.path));
  const hasOwnCodeTree = exists || !wt.enabled;
  const codeRoot = exists ? canonicalRoot(wt.path!) : base;
  const gitRepo = await isGitRepoDirAsync(codeRoot);
  if (!gitRepo || !hasOwnCodeTree) {
    const diffStats = { additions: 0, deletions: 0, filesChanged: 0 };
    if (gitRepo && opts.syncIndex !== false) {
      await updateTaskIndexDiffStats(base, taskId, diffStats).catch(() => {});
    }
    return {
      exists,
      isGitRepo: gitRepo,
      codeRoot,
      branch: wt.branch,
      head: null,
      baseHead: wt.baseHead,
      currentBaseBranchHead: null,
      codeTreeHash: null,
      dirty: false,
      aheadCommits: 0,
      behindCommits: 0,
      hasUnsavedWork: false,
      diffStats,
      changedFiles: [],
    };
  }

  const branchMode = resolveTaskBranchMode(wt);
  const trackUpstreamTip = hasOwnCodeTree;
  const [snap, currentBaseBranchHead] = await Promise.all([
    observeGitSnapshot(codeRoot, opts.fresh ? { bypassCoalesce: true } : undefined),
    trackUpstreamTip ? resolveBaseBranchTipAsync(base, wt.baseBranch, wt.baseRef) : Promise.resolve(null),
  ]);
  const head = snap?.head || null;
  const baseHead = exists && head ? await taskComparisonBaseAsync(codeRoot, wt) : wt.baseHead;
  let behindBase = baseHead;
  if (branchMode === "attach" && exists && head && currentBaseBranchHead) {
    const mbRes = await execGit(codeRoot, ["merge-base", head, currentBaseBranchHead]).catch(() => null);
    const mb = mbRes && mbRes.code === 0 ? mbRes.stdout.toString("utf8").trim() : "";
    behindBase = mb || null;
  }
  const [aheadCommits, behindCommits, numstat] = await Promise.all([
    head && baseHead && head !== baseHead
      ? countCommitsBetween(codeRoot, baseHead, head).catch(() => 0)
      : Promise.resolve(0),
    exists && behindBase && currentBaseBranchHead && behindBase !== currentBaseBranchHead
      ? countCommitsBetween(base, behindBase, currentBaseBranchHead).catch(() => 0)
      : Promise.resolve(0),
    parseGitNumstatAsync(codeRoot, baseHead),
  ]);
  const { diffStats, changedFiles } = numstat;
  const dirty = Boolean(snap?.dirty);
  const hasUnsavedWork = dirty || aheadCommits > 0;

  if (opts.syncIndex !== false) {
    await updateTaskIndexDiffStats(base, taskId, diffStats, {
      currentCodeTreeHash: snap?.fingerprint ?? null,
      currentBaseBranchHead,
      currentBaselineHead: baseHead ?? currentBaseBranchHead,
    }).catch(() => {});
  }

  return {
    exists,
    isGitRepo: true,
    codeRoot,
    branch: wt.branch,
    head,
    baseHead,
    currentBaseBranchHead,
    codeTreeHash: snap?.fingerprint ?? null,
    dirty,
    aheadCommits,
    behindCommits,
    hasUnsavedWork,
    diffStats,
    changedFiles,
  };
}

const MAX_OVERLAP_SCAN_CONCURRENCY = 4;
const MAX_OVERLAP_FILES_CACHE = 256;

interface OverlapFilesCacheEntry {
  signature: string;
  files: string[];
}

const overlapFilesCache = new Map<string, OverlapFilesCacheEntry>();

function setOverlapCache(key: string, entry: OverlapFilesCacheEntry): void {
  overlapFilesCache.delete(key);
  overlapFilesCache.set(key, entry);
  while (overlapFilesCache.size > MAX_OVERLAP_FILES_CACHE) {
    const oldest = overlapFilesCache.keys().next().value as string | undefined;
    if (!oldest) break;
    overlapFilesCache.delete(oldest);
  }
}

/**
 * Lightweight path-only worktree scanner used by overlap detection:
 * skips commit counts and untracked file line counting, and caches exact
 * changed-file lists keyed by (HEAD, baseRef, porcelain status) so unchanged
 * worktrees avoid redundant diff scans without risking stale reads.
 */
async function listTaskOverlapFilesFast(projectRoot: string, taskId: string): Promise<string[]> {
  const base = canonicalRoot(projectRoot);
  const state = readTaskState(base, taskId);
  const wt = state.worktree;
  if (!wt.enabled || !wt.path || !fs.existsSync(wt.path)) return [];
  const codeRoot = canonicalRoot(wt.path);

  const baseRef = wt.baseBranch ? `refs/heads/${wt.baseBranch}` : null;
  const [headRes, baseRes, statusRes] = await Promise.all([
    execGit(codeRoot, ["rev-parse", "--verify", "HEAD"]).catch(() => null),
    baseRef ? execGit(codeRoot, ["rev-parse", "--verify", baseRef]).catch(() => null) : Promise.resolve(null),
    execGit(codeRoot, ["status", "--porcelain", "-uall", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]).catch(
      () => null,
    ),
  ]);

  if (!headRes || headRes.code !== 0 || !statusRes || statusRes.code !== 0) {
    const fallback = await inspectTaskWorktree(base, taskId, { syncIndex: false });
    return fallback.changedFiles ?? [];
  }

  const head = headRes.stdout.toString("utf8").trim();
  const baseTip = baseRes && baseRes.code === 0 ? baseRes.stdout.toString("utf8").trim() : (wt.baseHead ?? "");
  const statusOut = statusRes.stdout.toString("utf8");

  const isClean = !statusOut.trim();

  // Fast zero-change path: clean working tree at base tip has no changed files.
  if (isClean && baseTip && head === baseTip) {
    return [];
  }

  const cacheKey = `${base}::${taskId}`;
  // Key by (head, baseTip, baseHead, statusOut) so BOTH clean and dirty worktrees hit the
  // path-list cache whenever the set of modified/untracked files has not changed.
  const stateSig = createHash("sha256")
    .update(`${head}\0${baseTip}\0${wt.baseHead ?? ""}\0${statusOut}`)
    .digest("hex")
    .slice(0, 24);
  const cached = overlapFilesCache.get(cacheKey);
  if (cached && cached.signature === stateSig) {
    return cached.files;
  }

  const baseHead = await taskComparisonBaseAsync(codeRoot, wt);
  const diffArgs = baseHead
    ? ["diff", "--name-only", baseHead, "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]
    : ["diff", "--name-only", "HEAD", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"];
  const untrackedArgs = [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
    ":(exclude).mangosteen",
    ":(exclude).omp/mangosteen",
  ];

  const [diffRes, untrackedRes] = await Promise.all([
    execGit(codeRoot, diffArgs).catch(() => null),
    execGit(codeRoot, untrackedArgs).catch(() => null),
  ]);

  const touched = new Set<string>();
  if (diffRes && diffRes.code === 0) {
    for (const line of diffRes.stdout.toString("utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) touched.add(trimmed);
    }
  }
  if (untrackedRes && untrackedRes.code === 0) {
    for (const rel of untrackedRes.stdout.toString("utf8").split("\0")) {
      if (rel && rel !== "node_modules" && !rel.startsWith("node_modules/")) {
        touched.add(rel);
      }
    }
  }

  const files = Array.from(touched).sort();
  setOverlapCache(cacheKey, { signature: stateSig, files });
  return files;
}

/**
 * Computes file-level overlap warnings across all open tasks in a project that have
 * active code changes. Bounds Git subprocess concurrency and caches unchanged worktrees.
 */
export async function detectWorktreeFileOverlaps(
  projectRoot: string,
  opts: { concurrency?: number } = {},
): Promise<Record<string, WorktreeFileOverlap[]>> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return {};
  const index = readTaskIndex(base);
  const candidates = index.tasks.filter(
    (entry) =>
      entry.status === "open" &&
      Boolean(entry.worktreePath) &&
      fs.existsSync(entry.worktreePath!),
  );
  if (candidates.length < 2) return {};

  const defaultBase =
    readProjectMetaOrNull(base)?.github?.defaultBaseBranch?.trim() ||
    (await resolveDefaultBaseBranch(base)) ||
    "__default__";

  const inspected: Array<{ id: string; title: string; groupKey: string; files: string[] }> = new Array(candidates.length);
  let cursor = 0;
  const maxWorkers = Math.max(1, Math.min(opts.concurrency ?? MAX_OVERLAP_SCAN_CONCURRENCY, candidates.length));
  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const entry = candidates[idx]!;
      try {
        const files = await listTaskOverlapFilesFast(base, entry.id);
        let groupKey = entry.baseBranch?.trim() || "";
        if (!groupKey) {
          try {
            const st = readTaskState(base, entry.id);
            groupKey = st.worktree.baseBranch?.trim() || defaultBase;
          } catch {
            groupKey = defaultBase;
          }
        }
        inspected[idx] = { id: entry.id, title: entry.title, groupKey, files };
      } catch {
        inspected[idx] = { id: entry.id, title: entry.title, groupKey: defaultBase, files: [] };
      }
    }
  };
  await Promise.all(Array.from({ length: maxWorkers }, () => worker()));

  const fileOwners = new Map<string, Array<{ id: string; title: string }>>();
  for (const item of inspected) {
    for (const file of item.files) {
      const key = `${item.groupKey}\0${file}`;
      const list = fileOwners.get(key);
      if (list) list.push({ id: item.id, title: item.title });
      else fileOwners.set(key, [{ id: item.id, title: item.title }]);
    }
  }

  const perTask = new Map<string, Map<string, { taskTitle: string; files: string[] }>>();
  for (const [groupFileKey, owners] of fileOwners.entries()) {
    if (owners.length < 2) continue;
    const sepIdx = groupFileKey.indexOf("\0");
    const file = sepIdx >= 0 ? groupFileKey.slice(sepIdx + 1) : groupFileKey;
    for (const owner of owners) {
      let peerMap = perTask.get(owner.id);
      if (!peerMap) {
        peerMap = new Map();
        perTask.set(owner.id, peerMap);
      }
      for (const peer of owners) {
        if (peer.id === owner.id) continue;
        let rec = peerMap.get(peer.id);
        if (!rec) {
          rec = { taskTitle: peer.title, files: [] };
          peerMap.set(peer.id, rec);
        }
        rec.files.push(file);
      }
    }
  }

  const result: Record<string, WorktreeFileOverlap[]> = {};
  for (const [taskId, peerMap] of perTask.entries()) {
    result[taskId] = Array.from(peerMap.entries()).map(([peerId, info]) => ({
      taskId: peerId,
      taskTitle: info.taskTitle,
      files: info.files.sort(),
    }));
  }
  return result;
}

/**
 * Commits all non-mangosteen working tree edits in a task worktree as an automatic WIP checkpoint.
 * Keeps `git diff <lastReviewCommit>..HEAD` exact and enables instant one-click rollback.
 */
export async function commitTaskWipCheckpoint(
  projectRoot: string,
  taskId: string,
  label = "turn",
  opts: { parentLeaseId?: string; throwOnError?: boolean } = {},
): Promise<{ committed: boolean; commitHash?: string; error?: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return { committed: false };
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return { committed: false };
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(
    wt,
    "write",
    { kind: "worktree:wip", taskId },
    async () => {
      try {
        const commitEnv = await resolveGitCommitEnvAsync(wt);
        const addRes = await execGit(
          wt,
          ["add", "-A", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"],
          30_000,
          undefined,
          commitEnv,
        );
        if (addRes.code !== 0) {
          throw new Error(addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim() || `git add exited ${addRes.code}`);
        }
        const stagedRes = await execGit(wt, ["diff", "--cached", "--name-only"], 15_000, undefined, commitEnv);
        if (stagedRes.code !== 0) {
          throw new Error(stagedRes.stderr.toString("utf8").trim() || `git diff --cached exited ${stagedRes.code}`);
        }
        if (!stagedRes.stdout.toString("utf8").trim()) return { committed: false };
        const msg = `wip(${taskId}): ${label}`;
        const commitRes = await execGit(wt, ["commit", "-m", msg, "--no-verify"], 30_000, undefined, commitEnv);
        if (commitRes.code !== 0) {
          throw new Error(
            commitRes.stderr.toString("utf8").trim() ||
              commitRes.stdout.toString("utf8").trim() ||
              `git commit exited ${commitRes.code}`,
          );
        }
        const headRes = await execGit(wt, ["rev-parse", "HEAD"], 10_000, undefined, commitEnv);
        const commitHash = headRes.code === 0 ? headRes.stdout.toString("utf8").trim() : undefined;
        return { committed: true, commitHash };
      } catch (err) {
        const errObj = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string } | null;
        const rawDetail = [
          typeof errObj?.stderr === "string"
            ? errObj.stderr
            : Buffer.isBuffer(errObj?.stderr)
              ? errObj.stderr.toString("utf8")
              : "",
          typeof errObj?.stdout === "string"
            ? errObj.stdout
            : Buffer.isBuffer(errObj?.stdout)
              ? errObj.stdout.toString("utf8")
              : "",
          errObj?.message ?? "",
        ]
          .map((s) => s.trim())
          .filter(Boolean)
          .join("\n");
        const cleanDetail = sanitizeOutput(rawDetail, 600).text;
        if (opts.throwOnError) {
          throw new MangosteenError(
            "execution_failed",
            `提交工作区改动失败，已保留 Worktree 以防止改动丢失${cleanDetail ? `：${cleanDetail}` : ""}`,
          );
        }
        return { committed: false, error: cleanDetail || "git commit 失败" };
      }
    },
    opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined,
  );
}

export function listTaskWipCheckpoints(projectRoot: string, taskId: string): CommitInfo[] {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return [];
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return [];
  }
  const wt = canonicalRoot(state.worktree.path);
  const itemsByHash = new Map<string, CommitInfo>();

  // 1. Real commits on the task branch ahead of baseHead.
  const baseHead = taskComparisonBase(wt, state.worktree);
  if (baseHead) {
    try {
      const out = gitRun(wt, [
        "log",
        "--format=%H%x00%h%x00%an%x00%ct%x00%s",
        "-n",
        "30",
        `${baseHead}..HEAD`,
      ]);
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [hash = "", shortHash = "", author = "", ts = "0", ...subject] = line.split("\0");
        if (!hash || itemsByHash.has(hash)) continue;
        itemsByHash.set(hash, {
          hash,
          shortHash,
          author,
          at: Number(ts) * 1000,
          subject: subject.join("\0"),
        });
      }
    } catch {
      // Ignore branch log errors.
    }
  }

  // 2. Non-intrusive hidden post-turn run snapshots (`refs/mangosteen/run-checkpoints/<taskId>/*`).
  const runPrefix = `refs/mangosteen/run-checkpoints/${taskId}/`;
  try {
    const out = gitRun(wt, [
      "for-each-ref",
      "--sort=-committerdate",
      "--count=30",
      "--format=%(objectname)%00%(objectname:short)%00%(authorname)%00%(committerdate:unix)%00%(refname:short)",
      runPrefix,
    ]);
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash = "", shortHash = "", author = "", ts = "0", refShort = ""] = line.split("\0");
      if (!hash || refShort.endsWith("-idx") || itemsByHash.has(hash)) continue;
      const tag = refShort.split("/").pop() || shortHash;
      itemsByHash.set(hash, {
        hash,
        shortHash,
        author: author || "Mangosteen",
        at: Number(ts) * 1000,
        subject: `checkpoint(${tag})`,
      });
    }
  } catch {
    // Ignore missing ref prefix.
  }

  return Array.from(itemsByHash.values())
    .sort((a, b) => b.at - a.at)
    .slice(0, 30);
}

export async function rollbackTaskToWipCheckpoint(
  projectRoot: string,
  taskId: string,
  targetCommit: string,
): Promise<{ head: string; diffStats: TaskDiffStats }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持 Worktree 回滚操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    throw new MangosteenError("not_found", "当前任务没有活跃的 Worktree 沙箱");
  }
  if (!/^[0-9a-f]{7,64}$/i.test(targetCommit)) {
    throw new MangosteenError("invalid_input", "无效的检查点 Commit SHA");
  }
  const wt = canonicalRoot(state.worktree.path);

  // Detect synthetic hidden run-checkpoint snapshots so we NEVER `git reset --hard` HEAD onto a
  // synthetic `mgs-wip-snapshot` commit; restore via `restoreTaskWorktreeToCheckpoint` instead.
  let isSyntheticSnapshot = false;
  let matchingRunRef: string | null = null;
  try {
    const subj = gitRun(wt, ["log", "-1", "--format=%s", targetCommit]);
    if (subj === "mgs-wip-snapshot") {
      isSyntheticSnapshot = true;
    }
    const runRefs = listRefsWithPrefix(wt, `refs/mangosteen/run-checkpoints/${taskId}/`);
    for (const refName of runRefs) {
      if (refName.endsWith("-idx")) continue;
      const oid = gitRun(wt, ["rev-parse", "--verify", refName]);
      if (oid === targetCommit || oid.startsWith(targetCommit)) {
        matchingRunRef = refName;
        break;
      }
    }
  } catch {
    // Best-effort probe; fall back to standard branch rollback if not a synthetic commit.
  }

  if (isSyntheticSnapshot) {
    let realBaseHead: string | null = null;
    try {
      const parent = gitRun(wt, ["rev-parse", "--verify", `${targetCommit}^1^{commit}`]);
      if (/^[0-9a-f]{7,64}$/i.test(parent)) realBaseHead = parent;
    } catch {
      // No parent commit.
    }
    let indexTree: string | null = null;
    if (matchingRunRef) {
      try {
        const idxOid = gitRun(wt, ["rev-parse", "--verify", `${matchingRunRef}-idx`]);
        if (/^[0-9a-f]{7,64}$/i.test(idxOid)) indexTree = idxOid;
      } catch {
        // Optional staged index snapshot not present.
      }
    }
    const restored = await restoreTaskWorktreeToCheckpoint(base, taskId, {
      gitCommit: targetCommit,
      baseHead: realBaseHead,
      indexTree,
    });
    return { head: restored.head, diffStats: restored.diffStats };
  }

  return withCodeRootLock(wt, "write", { kind: "worktree:rollback", taskId }, async () => {
    const env = await resolveGitCommitEnvAsync(wt);
    const resetRes = await execGit(wt, ["reset", "--hard", targetCommit], 30_000, undefined, env);
    if (resetRes.code !== 0) {
      throw new MangosteenError(
        "execution_failed",
        `回滚检查点失败: ${resetRes.stderr.toString("utf8").trim() || `git reset exited ${resetRes.code}`}`,
      );
    }
    const cleanRes = await execGit(
      wt,
      ["clean", "-fd", "-e", ".mangosteen", "-e", ".omp/mangosteen"],
      30_000,
      undefined,
      env,
    );
    if (cleanRes.code !== 0) {
      throw new MangosteenError(
        "execution_failed",
        `回滚检查点失败: ${cleanRes.stderr.toString("utf8").trim() || `git clean exited ${cleanRes.code}`}`,
      );
    }
    const head = (await revParseCommit(wt, "HEAD")) ?? targetCommit;
    const baseHead = await taskComparisonBaseAsync(wt, state.worktree);
    const { diffStats } = await parseGitNumstatAsync(wt, baseHead);
    await updateTaskIndexDiffStats(base, taskId, diffStats);
    return { head, diffStats };
  });
}

async function pinWorktreeSnapshotRefAsync(wt: string, refName: string, commitOid: string, strict = false): Promise<void> {
  try {
    const env = await resolveGitCommitEnvAsync(wt);
    const updateRes = await execGit(wt, ["update-ref", refName, commitOid], 15_000, undefined, env);
    if (updateRes.code !== 0) {
      throw new Error(updateRes.stderr.toString("utf8").trim() || `git update-ref exited ${updateRes.code}`);
    }
    if (strict) {
      const verifyRes = await execGit(wt, ["rev-parse", "--verify", refName]);
      const verified = verifyRes.code === 0 ? verifyRes.stdout.toString("utf8").trim() : "";
      if (verified !== commitOid) {
        throw new Error(`ref ${refName} mismatch (${verified} !== ${commitOid})`);
      }
    }
  } catch (err) {
    if (strict) {
      throw new MangosteenError(
        "execution_failed",
        `固定快照备份失败，已中止回退以防止数据丢失: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Best-effort ref pin for non-destructive pre-turn checkpoints.
  }
}

export function deleteWorktreeSnapshotRef(wt: string, refName: string): void {
  try {
    execFileSync("git", ["-C", wt, "update-ref", "-d", refName], {
      stdio: ["ignore", "pipe", "pipe"],
      env: resolveGitCommitEnv(wt),
    });
  } catch {
    // Ignore missing ref.
  }
}

function listRefsWithPrefix(gitDir: string, prefix: string): string[] {
  try {
    const out = gitRun(gitDir, ["for-each-ref", "--format=%(refname)", prefix]);
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Deletes checkpoint refs under `refs/mangosteen/checkpoints/<taskId>/` that are no longer
 * retained by either active task messages or surviving undo backups.
 */
export function pruneTaskCheckpointRefs(
  projectRoot: string,
  taskId: string,
  keepRefNames: ReadonlySet<string>,
): void {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !isGitRepoDir(base)) return;
  const prefix = `refs/mangosteen/checkpoints/${taskId}/`;
  for (const refName of listRefsWithPrefix(base, prefix)) {
    if (!keepRefNames.has(refName)) {
      deleteWorktreeSnapshotRef(base, refName);
    }
  }
}

/**
 * Deletes ephemeral run-checkpoint and review snapshot refs for a task while preserving
 * message checkpoints (`checkpoints/`) and undo backups (`rewind-backups/`) so reopening
 * a closed task retains full Rewind capability across Git GC.
 */
export function reviewRefName(taskId: string, runId: string): string {
  assertTaskId(taskId);
  const safeTag = runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return `refs/mangosteen/reviews/${taskId}/${safeTag}`;
}

export function pruneTaskReviewRefs(
  projectRoot: string,
  taskId: string,
  keepRefNames: ReadonlySet<string>,
): void {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !isGitRepoDir(base)) return;
  const prefix = `refs/mangosteen/reviews/${taskId}/`;
  for (const refName of listRefsWithPrefix(base, prefix)) {
    if (!keepRefNames.has(refName)) {
      deleteWorktreeSnapshotRef(base, refName);
    }
  }
}

export function deleteEphemeralTaskSnapshotRefs(projectRoot: string, taskId: string): void {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !isGitRepoDir(base)) return;
  for (const prefix of [
    `refs/mangosteen/run-checkpoints/${taskId}/`,
    `refs/mangosteen/reviews/${taskId}/`,
  ]) {
    for (const refName of listRefsWithPrefix(base, prefix)) {
      deleteWorktreeSnapshotRef(base, refName);
    }
  }
}

/**
 * Captures a non-intrusive post-turn working tree snapshot under a dedicated ref namespace
 * (`refs/mangosteen/run-checkpoints/<taskId>/<runId>`) without touching `HEAD` or `.git/index`.
 * Separate from `refs/mangosteen/checkpoints/` so message rewind pruning never deletes it.
 */
export async function captureTaskRunCheckpoint(
  projectRoot: string,
  taskId: string,
  runId: string,
  opts: { parentLeaseId?: string } = {},
): Promise<{
  captured: boolean;
  commitOid: string | null;
  baseHead: string | null;
  indexTree: string | null;
  refName: string | null;
  codeTreeHash: string | null;
}> {
  const empty = {
    captured: false,
    commitOid: null,
    baseHead: null,
    indexTree: null,
    refName: null,
    codeTreeHash: null,
  };
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return empty;
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return empty;
  }
  const wt = canonicalRoot(state.worktree.path);
  if (!(await isGitRepoDirAsync(wt))) return empty;

  return withCodeRootLock(
    wt,
    "read",
    { kind: "worktree:run_checkpoint", taskId },
    async () => {
      const snap = await observeGitSnapshot(wt);
      const baseHead = snap?.head && /^[0-9a-f]{7,64}$/i.test(snap.head) ? snap.head : null;
      if (!baseHead) {
        return { ...empty, codeTreeHash: snap?.fingerprint ?? null };
      }
      const snapshotCommit = await captureWorkingTreeTreeOid(wt, baseHead);
      const commitOid = /^[0-9a-f]{7,64}$/i.test(snapshotCommit) ? snapshotCommit : baseHead;
      const indexCommit = await captureStagedIndexCommit(wt, baseHead);
      const safeTag = runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
      const refName = `refs/mangosteen/run-checkpoints/${taskId}/${safeTag}`;
      await pinWorktreeSnapshotRefAsync(wt, refName, commitOid);
      if (indexCommit) {
        await pinWorktreeSnapshotRefAsync(wt, `${refName}-idx`, indexCommit);
      }
      return {
        captured: true,
        commitOid,
        baseHead,
        indexTree: indexCommit,
        refName,
        codeTreeHash: snap?.fingerprint ?? null,
      };
    },
    opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined,
  );
}

/**
 * Captures a GC-pinned working tree snapshot at the start of a `/review` run under
 * `refs/mangosteen/reviews/<taskId>/<runId>` so subsequent incremental reviews work
 * accurately even when the task worktree has uncommitted edits.
 */
export async function captureTaskReviewSnapshot(
  projectRoot: string,
  taskId: string,
  runId: string,
  opts: { deferPin?: boolean } = {},
): Promise<{
  commitOid: string | null;
  baseHead: string | null;
  refName: string | null;
}> {
  const empty = { commitOid: null, baseHead: null, refName: null };
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return empty;
  const state = readTaskState(base, taskId);
  const codeRoot = resolveTaskCodeRoot(base, state.worktree, taskId);
  if (!fs.existsSync(codeRoot) || !(await isGitRepoDirAsync(codeRoot))) return empty;

  const snap = await observeGitSnapshot(codeRoot, { bypassCoalesce: true });
  const baseHead = snap?.head && /^[0-9a-f]{7,64}$/i.test(snap.head) ? snap.head : null;
  if (!baseHead) return empty;
  const commitOid = await captureWorkingTreeTreeOid(codeRoot, baseHead, { strict: true, stripExcludedDirs: true });
  const [after, fingerprint] = await Promise.all([
    observeGitSnapshot(codeRoot, { bypassCoalesce: true }),
    computeCommitContentTreeFingerprint(codeRoot, commitOid),
  ]);
  if (!fingerprint || after?.head !== baseHead || after.fingerprint !== fingerprint || snap?.fingerprint !== fingerprint) {
    throw new MangosteenError("conflict", "捕获期间代码有变化，请等待工作区稳定后重新审查");
  }

  const refName = reviewRefName(taskId, runId);
  if (!opts.deferPin) await pinWorktreeSnapshotRefAsync(codeRoot, refName, commitOid, true);
  return { commitOid, baseHead, refName };
}

/**
 * Captures the staged Git index as a GC-safe commit object ONLY when staged changes differ from HEAD.
 * Preserves staged vs unstaged splits losslessly on rewind & undo.
 */
async function captureStagedIndexCommit(wt: string, baseHead: string): Promise<string | null> {
  const diffCached = await execGit(wt, [
    "diff",
    "--cached",
    "--quiet",
    "--",
    ".",
    ":(exclude).mangosteen",
    ":(exclude).omp/mangosteen",
    ":(exclude)node_modules",
  ]);
  // Exit code 0 => index matches HEAD; exit code 1 => staged differences exist.
  if (diffCached.code !== 1) return null;
  const writeRes = await execGit(wt, ["write-tree"]);
  if (writeRes.code !== 0) return null;
  const indexTreeOid = writeRes.stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{7,64}$/i.test(indexTreeOid)) return null;
  const commitRes = await execGit(
    wt,
    ["commit-tree", indexTreeOid, "-p", baseHead, "-m", "mgs-index-snapshot"],
    undefined,
    undefined,
    resolveGitCommitEnv(wt),
  );
  if (commitRes.code !== 0) return null;
  const commitOid = commitRes.stdout.toString("utf8").trim();
  return /^[0-9a-f]{7,64}$/i.test(commitOid) ? commitOid : null;
}

/**
 * Captures the exact working tree state (including uncommitted user edits and separate staged index
 * state when present) before a user turn executes, without mutating the branch history or index.
 */
export async function captureTaskWorktreeCheckpoint(
  projectRoot: string,
  taskId: string,
  refTag: string,
  opts: { skipLock?: boolean } = {},
): Promise<{
  gitCommit: string | null;
  baseHead: string | null;
  worktreeBaseHead: string | null;
  indexTree: string | null;
  refName: string | null;
  codeTreeHash: string | null;
}> {
  const empty = {
    gitCommit: null,
    baseHead: null,
    worktreeBaseHead: null,
    indexTree: null,
    refName: null,
    codeTreeHash: null,
  };
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return empty;
  }
  const state = readTaskState(base, taskId);
  const persistedWorktreeBaseHead = state.worktree.baseHead ?? null;
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    // Recycled clean worktree fallback: pin the branch head from the main repo if available.
    if (state.worktree.enabled && state.worktree.branch && (await isGitRepoDirAsync(base))) {
      try {
        const branchHead = await revParseCommit(base, `refs/heads/${state.worktree.branch}`);
        if (branchHead) {
          const safeTag = refTag.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
          const refName = `refs/mangosteen/checkpoints/${taskId}/${safeTag}`;
          await pinWorktreeSnapshotRefAsync(base, refName, branchHead);
          return {
            gitCommit: branchHead,
            baseHead: branchHead,
            worktreeBaseHead: persistedWorktreeBaseHead,
            indexTree: null,
            refName,
            codeTreeHash: null,
          };
        }
      } catch {
        // Ignore missing branch ref.
      }
    }
    return { ...empty, worktreeBaseHead: persistedWorktreeBaseHead };
  }
  const wt = canonicalRoot(state.worktree.path);
  if (!(await isGitRepoDirAsync(wt))) {
    return { ...empty, worktreeBaseHead: persistedWorktreeBaseHead };
  }
  const runCapture = async () => {
    const snap = await observeGitSnapshot(wt);
    const baseHead = snap?.head && /^[0-9a-f]{7,64}$/i.test(snap.head) ? snap.head : null;
    if (!baseHead) {
      return { ...empty, worktreeBaseHead: persistedWorktreeBaseHead, codeTreeHash: snap?.fingerprint ?? null };
    }
    const snapshotCommit = await captureWorkingTreeTreeOid(wt, baseHead);
    const validCommit = /^[0-9a-f]{7,64}$/i.test(snapshotCommit) ? snapshotCommit : baseHead;
    const indexCommit = await captureStagedIndexCommit(wt, baseHead);
    const safeTag = refTag.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const refName = `refs/mangosteen/checkpoints/${taskId}/${safeTag}`;
    await pinWorktreeSnapshotRefAsync(wt, refName, validCommit);
    if (indexCommit) {
      await pinWorktreeSnapshotRefAsync(wt, `${refName}-idx`, indexCommit);
    }
    return {
      gitCommit: validCommit,
      baseHead,
      worktreeBaseHead: persistedWorktreeBaseHead,
      indexTree: indexCommit,
      refName,
      codeTreeHash: snap?.fingerprint ?? null,
    };
  };
  if (opts.skipLock) {
    return runCapture();
  }
  return withCodeRootLock(wt, "read", { kind: "worktree:checkpoint", taskId }, runCapture);
}

/**
 * Computes the diff stats & affected file list between a target checkpoint commit and the current
 * live worktree (including uncommitted edits).
 */
export async function previewTaskWorktreeDiffAgainstCommit(
  projectRoot: string,
  taskId: string,
  targetCommit: string,
): Promise<{ valid: boolean; affectedFiles: TaskRewindAffectedFile[]; diffStats: TaskDiffStats }> {
  const empty = {
    valid: false,
    affectedFiles: [] as TaskRewindAffectedFile[],
    diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
  };
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !/^[0-9a-f]{7,64}$/i.test(targetCommit)) {
    return empty;
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return empty;
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(wt, "read", { kind: "worktree:rewind-preview", taskId }, async () => {
    const verify = await execGit(wt, ["cat-file", "-e", `${targetCommit}^{commit}`]);
    if (verify.code !== 0) return empty;
    const currentSnapshot = await captureWorkingTreeTreeOid(wt, "HEAD");
    if (!/^[0-9a-f]{7,64}$/i.test(currentSnapshot)) {
      return { valid: true, affectedFiles: [], diffStats: { additions: 0, deletions: 0, filesChanged: 0 } };
    }
    const [statusRes, numstatRes] = await Promise.all([
      execGit(wt, ["diff", "--name-status", targetCommit, currentSnapshot, "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]),
      execGit(wt, ["diff", "--numstat", targetCommit, currentSnapshot, "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]),
    ]);
    const statusByPath = new Map<string, string>();
    if (statusRes.code === 0) {
      for (const rawLine of statusRes.stdout.toString("utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parts = line.split("\t");
        const st = (parts[0] ?? "M").slice(0, 1);
        const filePath = parts.length >= 3 ? parts[2]! : parts[1]!;
        if (filePath) statusByPath.set(filePath, st);
      }
    }
    const affectedFiles: TaskRewindAffectedFile[] = [];
    let additions = 0;
    let deletions = 0;
    if (numstatRes.code === 0) {
      for (const rawLine of numstatRes.stdout.toString("utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const add = parts[0] === "-" ? 0 : Math.max(0, Number.parseInt(parts[0]!, 10) || 0);
        const del = parts[1] === "-" ? 0 : Math.max(0, Number.parseInt(parts[1]!, 10) || 0);
        const filePath = parts.slice(2).join("\t");
        additions += add;
        deletions += del;
        affectedFiles.push({
          path: filePath,
          status: statusByPath.get(filePath) ?? "M",
          additions: add,
          deletions: del,
        });
      }
    }
    return {
      valid: true,
      affectedFiles,
      diffStats: {
        additions,
        deletions,
        filesChanged: affectedFiles.length,
      },
    };
  });
}

/**
 * Captures and strictly verifies a durable Git backup (working tree + separate staged index)
 * BEFORE any destructive worktree reset occurs. Throws on any capture or ref-pin failure.
 */
export async function captureWorktreeDurableBackup(
  projectRoot: string,
  taskId: string,
  backupRefTag: string,
  opts: { parentLeaseId?: string } = {},
): Promise<{
  head: string;
  snapshotCommit: string;
  indexTree: string | null;
  backupRefName: string;
  indexBackupRefName: string | null;
  codeTreeHash: string | null;
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持 Worktree 备份");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    throw new MangosteenError("not_found", "当前任务没有活跃的 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(
    wt,
    "read",
    { kind: "worktree:backup", taskId },
    async () => {
    const observed = await observeGitSnapshotWithEntries(wt, { bypassCoalesce: true });
    const snap = observed?.snapshot ?? null;
    const curHead = gitRun(wt, ["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{7,64}$/i.test(curHead)) {
      throw new MangosteenError("execution_failed", "无法读取当前 Worktree HEAD，已中止回退以防止数据丢失");
    }
    const snapshotCommit = await captureWorkingTreeTreeOid(wt, curHead, { strict: true });
    if (!/^[0-9a-f]{7,64}$/i.test(snapshotCommit)) {
      throw new MangosteenError("execution_failed", "生成回退前工作区快照失败，已中止回退");
    }
    const hasNonExcludedDirty = (observed?.entries ?? []).some((e) => !isExcludedGitPath(e.path));
    if (hasNonExcludedDirty && snapshotCommit === curHead) {
      throw new MangosteenError("execution_failed", "未能可靠快照当前未提交改动，已中止回退以防止数据丢失");
    }
    const verifySnap = await execGit(wt, ["cat-file", "-e", `${snapshotCommit}^{commit}`]);
    if (verifySnap.code !== 0) {
      throw new MangosteenError("execution_failed", "回退前快照对象校验失败，已中止回退");
    }
    const indexCommit = await captureStagedIndexCommit(wt, curHead);
    const safeTag = backupRefTag.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const backupRefName = `refs/mangosteen/rewind-backups/${taskId}/${safeTag}`;
    await pinWorktreeSnapshotRefAsync(wt, backupRefName, snapshotCommit, true);

    let indexBackupRefName: string | null = null;
    if (indexCommit) {
      indexBackupRefName = `${backupRefName}-idx`;
      await pinWorktreeSnapshotRefAsync(wt, indexBackupRefName, indexCommit, true);
    }

    return {
      head: curHead,
      snapshotCommit,
      indexTree: indexCommit,
      backupRefName,
      indexBackupRefName,
      codeTreeHash: snap?.fingerprint ?? null,
    };
  }, opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined);
}

/**
 * Reads current worktree fingerprint & staged index tree OID for stale-undo validation.
 */
export async function inspectWorktreeStateFingerprint(
  projectRoot: string,
  taskId: string,
  opts: { parentLeaseId?: string } = {},
): Promise<{ head: string | null; codeTreeHash: string | null; indexTreeOid: string | null }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return { head: null, codeTreeHash: null, indexTreeOid: null };
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return { head: null, codeTreeHash: null, indexTreeOid: null };
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(
    wt,
    "read",
    { kind: "worktree:inspect-fp", taskId },
    async () => {
      const snap = await observeGitSnapshot(wt, { bypassCoalesce: true });
      const wtRes = await execGit(wt, ["write-tree"]);
      const indexTreeOid = wtRes.code === 0 ? wtRes.stdout.toString("utf8").trim() || null : null;
      return {
        head: snap?.head || null,
        codeTreeHash: snap?.fingerprint ?? null,
        indexTreeOid,
      };
    },
    opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined,
  );
}

/**
 * Restores a task worktree to a saved checkpoint commit (and optional baseHead + separate staged indexTree).
 * Preserves excluded paths (.mangosteen, .omp/mangosteen, node_modules) identically to snapshot capture.
 */
export async function restoreTaskWorktreeToCheckpoint(
  projectRoot: string,
  taskId: string,
  opts: {
    gitCommit: string;
    baseHead?: string | null;
    worktreeBaseHead?: string | null;
    indexTree?: string | null;
    parentLeaseId?: string;
  },
): Promise<{
  head: string;
  diffStats: TaskDiffStats;
  codeTreeHash: string | null;
  indexTreeOid: string | null;
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持 Worktree 回退操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    throw new MangosteenError("not_found", "当前任务没有活跃的 Worktree 沙箱");
  }
  if (!/^[0-9a-f]{7,64}$/i.test(opts.gitCommit)) {
    throw new MangosteenError("invalid_input", "无效的检查点 Commit SHA");
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(
    wt,
    "write",
    { kind: "worktree:rewind", taskId },
    async () => {
    const verify = await execGit(wt, ["cat-file", "-e", `${opts.gitCommit}^{commit}`]);
    if (verify.code !== 0) {
      throw new MangosteenError("not_found", "目标检查点对应的 Git 快照已不存在，无法恢复代码");
    }

    const env = await resolveGitCommitEnvAsync(wt);
    const runChecked = async (args: string[]) => {
      const res = await execGit(wt, args, 30_000, undefined, env);
      if (res.code !== 0) {
        const detail = res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim() || `git ${args[0]} exited ${res.code}`;
        throw new MangosteenError("execution_failed", `恢复检查点失败: ${detail}`);
      }
    };
    await runChecked(["reset", "--hard", opts.gitCommit]);
    await runChecked(["clean", "-fd", "-e", ".mangosteen", "-e", ".omp/mangosteen", "-e", "node_modules"]);
    if (opts.baseHead && opts.baseHead !== opts.gitCommit && /^[0-9a-f]{7,64}$/i.test(opts.baseHead)) {
      const verifyBase = await execGit(wt, ["cat-file", "-e", `${opts.baseHead}^{commit}`]);
      if (verifyBase.code === 0) {
        await runChecked(["reset", "--mixed", opts.baseHead]);
      }
    }
    if (opts.indexTree && /^[0-9a-f]{7,64}$/i.test(opts.indexTree)) {
      const verifyIdx = await execGit(wt, ["cat-file", "-e", `${opts.indexTree}^{tree}`]);
      if (verifyIdx.code === 0) {
        await runChecked(["read-tree", `${opts.indexTree}^{tree}`]);
      }
    }

    const head = (await revParseCommit(wt, "HEAD")) ?? opts.gitCommit;
    const effectiveWorktree =
      opts.worktreeBaseHead !== undefined
        ? { ...state.worktree, baseHead: opts.worktreeBaseHead }
        : state.worktree;
    const compBase = await taskComparisonBaseAsync(wt, effectiveWorktree);
    const { diffStats } = await parseGitNumstatAsync(wt, compBase);
    const postSnap = await observeGitSnapshot(wt);
    const wtRes = await execGit(wt, ["write-tree"]);
    const indexTreeOid = wtRes.code === 0 ? wtRes.stdout.toString("utf8").trim() || null : null;
    await updateTaskIndexDiffStats(base, taskId, diffStats);
    return {
      head,
      diffStats,
      codeTreeHash: postSnap?.fingerprint ?? null,
      indexTreeOid,
    };
  }, opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined);
}

/**
 * Safely removes a task's physical worktree directory (and optionally its local branch).
 * Refuses to delete dirty or unmerged work unless `force: true`.
 * User-owned attached branches (`isTaskOwnedEphemeralBranch(wt) === false`) are NEVER deleted
 * unless `allowDeleteUnownedBranch: true` is explicitly passed by an intentional user action.
 */
export async function cleanupTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: {
    force?: boolean;
    deleteBranch?: boolean;
    allowDeleteUnownedBranch?: boolean;
    markRecycled?: boolean;
    dryRun?: boolean;
    parentLeaseId?: string;
  } = {},
): Promise<{ cleaned: boolean; hadUnsavedWork: boolean; contentAlreadyLanded?: boolean; reason?: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return { cleaned: false, hadUnsavedWork: false, reason: "no_worktree" };
  }
  const state = readTaskState(base, taskId);
  const wt = state.worktree;
  const isOwnedEphemeral = isTaskOwnedEphemeralBranch(wt);
  const willDeleteBranch =
    opts.deleteBranch !== false &&
    Boolean(wt.branch) &&
    (isOwnedEphemeral || opts.allowDeleteUnownedBranch === true);

  if (!wt.path && !willDeleteBranch) {
    return { cleaned: false, hadUnsavedWork: false, reason: "no_worktree" };
  }

  const evaluateAtRisk = async () => {
    const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
    let contentAlreadyLanded = false;
    // For attached user branches whose ref will NOT be deleted, committed work stays safely on the branch;
    // only uncommitted working-tree edits (`dirty`) risk being lost when unmounting the worktree.
    const hasAtRiskWork = isOwnedEphemeral || willDeleteBranch ? inspection.hasUnsavedWork : inspection.dirty;

    if (hasAtRiskWork && !opts.force) {
      if (!inspection.dirty && wt.branch && wt.baseBranch) {
        contentAlreadyLanded = await isBranchContentLanded(base, wt.baseBranch, wt.branch);
      }
      if (!contentAlreadyLanded) {
        return {
          blocked: true as const,
          hasAtRiskWork: true,
          contentAlreadyLanded: false,
        };
      }
    }
    return {
      blocked: false as const,
      hasAtRiskWork,
      contentAlreadyLanded,
    };
  };

  if (opts.dryRun) {
    const pre = await evaluateAtRisk();
    if (pre.blocked) {
      return {
        cleaned: false,
        hadUnsavedWork: true,
        contentAlreadyLanded: false,
        reason: "unsaved_work",
      };
    }
    return {
      cleaned: false,
      hadUnsavedWork: false,
      contentAlreadyLanded: pre.contentAlreadyLanded,
      reason: "dry_run_clean",
    };
  }

  const wtCanonical = wt.path && fs.existsSync(wt.path) ? canonicalRoot(wt.path) : null;
  const runRemovalLocked = async () => {
    // Re-evaluate dirty/unmerged state inside the worktree write lock so concurrent edits
    // landing right before cleanup can never be silently discarded on non-force cleanup.
    const checked = await evaluateAtRisk();
    if (checked.blocked) {
      return {
        cleaned: false,
        hadUnsavedWork: true,
        contentAlreadyLanded: false,
        reason: "unsaved_work",
      };
    }
    await withCodeRootLock(
      base,
      "write",
      { kind: "worktree:cleanup", taskId },
      async () => {
        if (wt.path && fs.existsSync(wt.path)) {
          const rmRes = await execGit(base, ["worktree", "remove", "--force", wt.path], 30_000).catch(() => null);
          if (!rmRes || rmRes.code !== 0) {
            fs.rmSync(wt.path, { recursive: true, force: true });
            await execGit(base, ["worktree", "prune"], 15_000).catch(() => null);
          }
        }
        if (willDeleteBranch && wt.branch) {
          await execGit(base, ["branch", "-D", wt.branch], 15_000).catch(() => null);
        }
        // Clean only ephemeral run/review refs on worktree cleanup; keep message checkpoints &
        // rewind backups reachable until permanent task deletion so reopening retains Rewind.
        if (!opts.markRecycled) {
          deleteEphemeralTaskSnapshotRefs(base, taskId);
        }
      },
      wtCanonical === base && opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined,
    );
    return {
      cleaned: true,
      hadUnsavedWork: checked.contentAlreadyLanded ? false : checked.hasAtRiskWork,
      ...(checked.contentAlreadyLanded ? { contentAlreadyLanded: true } : {}),
    };
  };

  const removal =
    wtCanonical && wtCanonical !== base
      ? await withCodeRootLock(
          wtCanonical,
          "write",
          { kind: "worktree:cleanup", taskId },
          runRemovalLocked,
          opts.parentLeaseId ? { parentLeaseId: opts.parentLeaseId } : undefined,
        )
      : await runRemovalLocked();

  if (!removal.cleaned) {
    return removal;
  }

  await updateTaskMeta(base, taskId, {
    worktree: {
      ...wt,
      path: null,
      branch: willDeleteBranch ? null : wt.branch,
      ...(opts.markRecycled ? { recycledAt: Date.now() } : {}),
    },
  });
  await updateTaskIndexDiffStats(base, taskId, { additions: 0, deletions: 0, filesChanged: 0 }).catch(() => {});
  return removal;
}

/**
 * Level 3 automatic lifecycle: recycles idle zero-change worktrees older than `idleHours`
 * so pure Q&A / stale tasks never bloat disk. Active running task IDs are skipped.
 */
export async function recycleIdleCleanWorktrees(
  projectRoot: string,
  opts: {
    activeTaskIds?: ReadonlySet<string>;
    isTaskActive?: (taskId: string) => boolean;
    withTaskLock?: (taskId: string, fn: () => Promise<void>) => Promise<void>;
    now?: number;
    overrideIdleHours?: number;
    onBeforeRecycleTask?: (taskId: string) => void;
  } = {},
): Promise<string[]> {
  const base = canonicalRoot(projectRoot);
  const meta = readProjectMetaOrNull(base);
  if (!meta || isGeneralWorkspaceMeta(meta)) return [];
  const idleHours = opts.overrideIdleHours ?? meta.worktree?.autoCleanupIdleHours ?? 24;
  if (idleHours <= 0) return [];

  const now = opts.now ?? Date.now();
  const thresholdMs = idleHours * 3600 * 1000;
  const index = readTaskIndex(base);
  const recycled: string[] = [];

  const isRetryableFailedReview = (state: TaskState): boolean => {
    const latestRun = [...state.runs].reverse().find((r) => !r.rewound);
    return Boolean(
      latestRun &&
      latestRun.action === "review" &&
      latestRun.status === "failed" &&
      latestRun.reviewInput,
    );
  };

  for (const entry of index.tasks) {
    if (!entry.worktreePath) continue;
    if (opts.activeTaskIds?.has(entry.id) || opts.isTaskActive?.(entry.id)) continue;
    if (now - entry.updatedAt < thresholdMs) continue;
    const recycleOne = async () => {
      if (opts.activeTaskIds?.has(entry.id) || opts.isTaskActive?.(entry.id)) return;
      const state = readTaskState(base, entry.id);
      if (
        state.messages.some((m) => m.delegation?.status === "running") ||
        state.queuedTurns.length > 0 ||
        isRetryableFailedReview(state)
      ) {
        return;
      }
      opts.onBeforeRecycleTask?.(entry.id);
      const res = await cleanupTaskWorktree(base, entry.id, {
        force: false,
        deleteBranch: true,
        markRecycled: true,
      });
      if (res.cleaned) {
        recycled.push(entry.id);
      }
    };
    try {
      if (opts.withTaskLock) {
        await opts.withTaskLock(entry.id, recycleOne);
      } else {
        await recycleOne();
      }
    } catch {
      // Skip individual failures (including lock conflicts if task became busy) during background sweep.
    }
  }
  return recycled;
}

/**
 * After merging a task into `targetBranch`, fast-forward clean sibling spawn worktrees that share
 * the exact same `baseBranch` so parallel tasks on other branches are never polluted.
 */
export async function cascadeFastForwardCleanWorktrees(
  projectRoot: string,
  excludeOrOpts?:
    | string
    | {
        excludeTaskId?: string;
        targetBranch?: string;
        targetRef?: string;
        targetHead?: string;
        activeTaskIds?: ReadonlySet<string>;
      },
  legacyActiveTaskIds?: ReadonlySet<string>,
): Promise<CascadeSyncItemResult[]> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !isGitRepoDir(base)) return [];

  const opts =
    typeof excludeOrOpts === "object" && excludeOrOpts !== null
      ? excludeOrOpts
      : { excludeTaskId: excludeOrOpts, activeTaskIds: legacyActiveTaskIds };

  const targetBranch = opts.targetBranch?.trim() || (await readCurrentGitBranch(base)) || null;
  const effectiveTargetRef = opts.targetRef?.trim() || (targetBranch ? `refs/heads/${targetBranch}` : null);
  let targetHead = opts.targetHead?.trim() || "";
  if (!targetHead) {
    targetHead =
      (targetBranch ? await resolveBaseBranchTipAsync(base, targetBranch, effectiveTargetRef) : null) ??
      (await revParseCommit(base, "HEAD")) ??
      "";
  }
  if (!targetHead) return [];

  const index = readTaskIndex(base);
  const results: CascadeSyncItemResult[] = [];
  for (const entry of index.tasks) {
    if (entry.status !== "open" || entry.id === opts.excludeTaskId) continue;
    if (!entry.worktreePath || !fs.existsSync(entry.worktreePath)) continue;
    if (opts.activeTaskIds?.has(entry.id)) continue;

    try {
      const state = readTaskState(base, entry.id);
      // Never fast-forward user-owned attached branches or tasks targeting a different baseBranch/baseRef.
      if (!isTaskOwnedEphemeralBranch(state.worktree)) continue;
      if (targetBranch && state.worktree.baseBranch && state.worktree.baseBranch !== targetBranch) {
        continue;
      }
      if (effectiveTargetRef && state.worktree.baseRef && state.worktree.baseRef !== effectiveTargetRef) {
        continue;
      }

      const inspection = await inspectTaskWorktree(base, entry.id, { syncIndex: false });
      if (!inspection.head || inspection.head === targetHead) {
        results.push({ taskId: entry.id, status: "up_to_date", behindCount: 0 });
        continue;
      }
      if (inspection.hasUnsavedWork) {
        const behind = await countCommitsBetween(base, inspection.head, targetHead).catch(() => 1);
        results.push({ taskId: entry.id, status: "drifted", behindCount: behind });
        continue;
      }

      let syncedInLock = false;
      let driftedBehind = 0;
      await withCodeRootLock(inspection.codeRoot, "write", { kind: "worktree:cascade", taskId: entry.id }, async () => {
        const lockedSnap = await observeGitSnapshot(inspection.codeRoot);
        const lockedHead = lockedSnap?.head || null;
        if (!lockedHead || lockedSnap?.dirty) {
          driftedBehind = lockedHead ? await countCommitsBetween(base, lockedHead, targetHead).catch(() => 1) : 1;
          return;
        }
        if (lockedHead === targetHead) {
          syncedInLock = true;
          return;
        }
        // Strictly verify targetHead is a fast-forward descendant of current worktree HEAD so
        // diverged refs (e.g. remote-based tasks) can NEVER be hard-reset to an unrelated branch tip.
        const canFastForward = await isAncestorCommit(inspection.codeRoot, lockedHead, targetHead);
        if (!canFastForward) {
          driftedBehind = await countCommitsBetween(base, lockedHead, targetHead).catch(() => 1);
          return;
        }
        const resetEnv = await resolveGitCommitEnvAsync(inspection.codeRoot);
        const resetRes = await execGit(inspection.codeRoot, ["reset", "--hard", targetHead], 30_000, undefined, resetEnv);
        if (resetRes.code !== 0) {
          throw new Error(resetRes.stderr.toString("utf8").trim() || `git reset exited ${resetRes.code}`);
        }
        syncedInLock = true;
      });
      if (!syncedInLock) {
        results.push({ taskId: entry.id, status: "drifted", behindCount: Math.max(1, driftedBehind) });
        continue;
      }
      await updateTaskMeta(base, entry.id, {
        worktree: { ...state.worktree, baseHead: targetHead },
      });
      results.push({ taskId: entry.id, status: "synced", behindCount: 0 });
    } catch (err) {
      results.push({
        taskId: entry.id,
        status: "error",
        behindCount: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

/**
 * Merges latest baseBranch tip into a task's worktree branch when requested by the user.
 */
export async function syncTaskWorktreeWithMain(
  projectRoot: string,
  taskId: string,
): Promise<{ synced: boolean; conflict: boolean; head: string; message: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持基线同步操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    throw new MangosteenError("not_found", "当前任务没有活跃的 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  const branchMode = resolveTaskBranchMode(state.worktree);
  const declaredBaseBranch = state.worktree.baseBranch?.trim() || null;
  const targetLabel = declaredBaseBranch || "目标基线";
  const mainHead = await resolveBaseBranchTipAsync(base, declaredBaseBranch, state.worktree.baseRef);
  if (!mainHead) {
    throw new MangosteenError(
      "not_found",
      declaredBaseBranch
        ? `未找到任务声明的基线分支 ${declaredBaseBranch}，无法同步`
        : "无法解析主仓库基线提交，无法同步",
    );
  }
  return withCodeRootLock(wt, "write", { kind: "worktree:sync", taskId }, async (lease) => {
    const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
    // Only ephemeral spawn branches with zero edits may fast-forward via reset --hard;
    // attached user branches MUST preserve their pre-task commit history via merge.
    if (branchMode === "spawn" && !inspection.hasUnsavedWork) {
      const resetRes = await execGit(wt, ["reset", "--hard", mainHead], 30_000);
      if (resetRes.code !== 0) {
        throw new MangosteenError(
          "execution_failed",
          `同步 ${targetLabel} 失败：${resetRes.stderr.toString("utf8").trim() || `git reset exited ${resetRes.code}`}`,
        );
      }
      await updateTaskMeta(base, taskId, { worktree: { ...state.worktree, baseHead: mainHead } });
      return { synced: true, conflict: false, head: mainHead, message: `已快进同步到最新 ${targetLabel}` };
    }
    if (inspection.dirty) {
      // Pre-flight conflict check against an ephemeral working-tree snapshot BEFORE mutating HEAD.
      const rightSnapshot = await captureWorkingTreeTreeOid(wt, "HEAD");
      if (rightSnapshot && /^[0-9a-f]{7,64}$/i.test(rightSnapshot)) {
        const preConflict = await inspectMergeTreeConflict(wt, {
          leftRef: mainHead,
          rightRef: rightSnapshot,
        });
        if (!preConflict.unavailable && !preConflict.clean) {
          const head = (await revParseCommit(wt, "HEAD")) ?? "";
          const fileHint =
            preConflict.conflictFiles.length > 0
              ? `（冲突文件：${preConflict.conflictFiles.slice(0, 6).join(", ")}${
                  preConflict.conflictFiles.length > 6 ? ` 等共 ${preConflict.conflictFiles.length} 个` : ""
                }）`
              : "";
          return {
            synced: false,
            conflict: true,
            head,
            message: `与 ${targetLabel} 存在冲突${fileHint}，未改写当前分支，可在对话中让 Agent 协助解决`,
          };
        }
      }
      await commitTaskWipCheckpoint(base, taskId, "pre-sync", { parentLeaseId: lease.id });
    }
    const syncMergeMsg = `sync(${taskId}): merge ${declaredBaseBranch || mainHead.slice(0, 8)} (${mainHead.slice(0, 8)})`;
    const mergeEnv = await resolveGitCommitEnvAsync(wt);
    const mergeRes = await execGit(wt, ["merge", "--no-edit", "-m", syncMergeMsg, mainHead], 60_000, undefined, mergeEnv);
    if (mergeRes.code !== 0) {
      const stderrText = [mergeRes.stderr.toString("utf8"), mergeRes.stdout.toString("utf8")].join("\n");
      let isConflict = /CONFLICT|Automatic merge failed/i.test(stderrText);
      if (!isConflict) {
        const unmergedRes = await execGit(wt, ["diff", "--name-only", "--diff-filter=U"]).catch(() => null);
        isConflict = Boolean(unmergedRes && unmergedRes.code === 0 && unmergedRes.stdout.toString("utf8").trim().length > 0);
      }
      await execGit(wt, ["merge", "--abort"]).catch(() => null);
      if (isConflict) {
        const head = (await revParseCommit(wt, "HEAD")) ?? "";
        return {
          synced: false,
          conflict: true,
          head,
          message: `与 ${targetLabel} 存在冲突，已自动中止合并，可在对话中让 Agent 协助解决`,
        };
      }
      const detail = stderrText.replace(/\s+/g, " ").trim().slice(0, 240);
      throw new MangosteenError("execution_failed", detail ? `同步 ${targetLabel} 失败：${detail}` : `同步 ${targetLabel} 失败`);
    }
    const head = (await revParseCommit(wt, "HEAD")) ?? mainHead;
    const latestState = readTaskState(base, taskId);
    if (branchMode === "spawn") {
      await updateTaskMeta(base, taskId, { worktree: { ...latestState.worktree, baseHead: mainHead } });
    } else if (!inspection.hasUnsavedWork) {
      await updateTaskMeta(base, taskId, { worktree: { ...latestState.worktree, baseHead: head } });
    }
    return { synced: true, conflict: false, head, message: `已将最新 ${targetLabel} 变更合入当前沙箱` };
  });
}

/**
 * Applies a captured Git snapshot tree/commit OID into a newly provisioned worktree
 * as unstaged working-tree edits (`read-tree --reset -u` + `reset --mixed HEAD`),
 * leaving the source worktree completely untouched and preserving binary files safely.
 */
export async function applySnapshotTreeToWorktree(
  newWtPath: string,
  snapshotTreeOid: string,
  opts: { taskId?: string } = {},
): Promise<void> {
  if (!snapshotTreeOid || !/^[0-9a-f]{7,64}$/i.test(snapshotTreeOid.trim())) {
    throw new MangosteenError("invalid_input", "无效的工作区快照 Tree OID");
  }
  const oid = snapshotTreeOid.trim();
  const wt = canonicalRoot(newWtPath);
  if (!fs.existsSync(wt) || !(await isGitRepoDirAsync(wt))) {
    throw new MangosteenError("not_found", "目标 Worktree 目录不存在或不是有效的 Git 工作区");
  }
  await withCodeRootLock(wt, "write", { kind: "worktree:apply_snapshot", taskId: opts.taskId }, async () => {
    const verify = await execGit(wt, ["cat-file", "-e", `${oid}^{tree}`]);
    if (verify.code !== 0) {
      throw new MangosteenError("not_found", "工作区快照对象不存在，无法应用未提交改动");
    }
    const env = await resolveGitCommitEnvAsync(wt);
    const readTreeRes = await execGit(wt, ["read-tree", "--reset", "-u", oid], 60_000, undefined, env);
    if (readTreeRes.code !== 0) {
      const detail =
        readTreeRes.stderr.toString("utf8").trim() ||
        readTreeRes.stdout.toString("utf8").trim() ||
        `git read-tree exited ${readTreeRes.code}`;
      throw new MangosteenError("execution_failed", `应用未提交改动到新 Worktree 失败: ${sanitizeOutput(detail, 400).text}`);
    }
    const resetRes = await execGit(wt, ["reset", "--mixed", "HEAD"], 30_000, undefined, env);
    if (resetRes.code !== 0) {
      const detail =
        resetRes.stderr.toString("utf8").trim() ||
        resetRes.stdout.toString("utf8").trim() ||
        `git reset exited ${resetRes.code}`;
      throw new MangosteenError("execution_failed", `重置新 Worktree 暂存区失败: ${sanitizeOutput(detail, 400).text}`);
    }
  });
}
