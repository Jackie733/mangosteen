import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { atomicWriteBuffer, atomicWriteFile, canonicalRoot, readBoundedText, resolveSafePath } from "./fs.ts";
import {
  ensureGeneralTaskScratchDir,
  generalTaskScratchDirPath,
  isGeneralWorkspace,
  isGeneralWorkspaceMeta,
  resolveHubBaseDir,
  resolveValidatedTaskScratchDir,
} from "./general_workspace.ts";
import {
  countCommitsBetween,
  isBranchContentLanded,
  observeGitSnapshot,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  resolveTargetMainRef,
} from "./git.ts";
import { execGit } from "./git/commands.ts";
import {
  readProjectMetaOrNull,
  readTaskIndex,
  readTaskState,
  updateTaskIndexDiffStats,
} from "./task_store.ts";
import { updateTaskMeta } from "./task_engine.ts";
import type {
  CascadeSyncItemResult,
  CommitInfo,
  ProjectMetadata,
  TaskDiffStats,
  TaskWorktreeState,
} from "./types.ts";
import { assertTaskId, sanitizeOutput } from "./validate.ts";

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
  codeTreeHash: string | null;
  dirty: boolean;
  aheadCommits: number;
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

function projectWorktreeDir(projectRoot: string, taskId: string): string {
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
    env: resolveGitCommitEnv(cwd),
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

function copyGitIgnoredConfigs(base: string, wtPath: string, projectMeta: ProjectMetadata | null): string[] {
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
    const out = execFileSync("git", ["-C", base, "check-ignore", "--stdin", "-z"], {
      input: `${candidates.join("\0")}\0`,
      stdio: ["pipe", "pipe", "ignore"],
    });
    ignored = new Set(out.toString("utf8").split("\0").filter(Boolean));
  } catch (err) {
    const stdout = (err as { stdout?: Buffer | string })?.stdout;
    if (stdout) {
      const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
      ignored = new Set(text.split("\0").filter(Boolean));
    }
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
): Promise<{ status: "ok" | "failed"; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-lc", script], {
      cwd: wtPath,
      env: {
        ...process.env,
        MANGOSTEEN_PROJECT_ROOT: projectRoot,
        MANGOSTEEN_WORKTREE_PATH: wtPath,
      },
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
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failure.
      }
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

function ensureLocalWorktreeExclude(wtPath: string): void {
  try {
    const gitDir = gitRun(wtPath, ["rev-parse", "--git-dir"]);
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

/**
 * Provisions a dedicated Git worktree for a task (called directly on task creation,
 * or transparently when remounting an idle-recycled worktree).
 */
export async function createTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: { baseBranch?: string; ignoreSetupFailure?: boolean } = {},
): Promise<TaskWorktreeState> {
  assertTaskId(taskId);
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMetaOrNull(base);
  const worktreeEnabled = !isGeneralWorkspaceMeta(projectMeta) && projectMeta?.worktree?.enabled !== false;

  if (!worktreeEnabled || !isGitRepoDir(base)) {
    const fallback: TaskWorktreeState = {
      enabled: false,
      path: null,
      branch: null,
      baseBranch: null,
      baseHead: null,
    };
    await updateTaskMeta(base, taskId, { worktree: fallback });
    return fallback;
  }

  return withCodeRootLock(base, "write", { kind: "worktree:create", taskId }, async () => {
    const targetRef = await resolveTargetMainRef(base, opts.baseBranch ?? projectMeta?.github?.defaultBaseBranch ?? projectMeta?.gitee?.defaultBaseBranch);
    const baseBranch = targetRef?.baseBranch ?? (await resolveDefaultBaseBranch(base)) ?? "main";
    let baseHead: string | null = null;
    try {
      baseHead = gitRun(base, ["rev-parse", "HEAD"]);
    } catch {
      baseHead = null;
    }
    if (!baseHead) {
      // Unborn repository (no commits yet): fall back to main checkout until initial commit exists.
      const fallback: TaskWorktreeState = {
        enabled: false,
        path: null,
        branch: null,
        baseBranch,
        baseHead: null,
      };
      await updateTaskMeta(base, taskId, { worktree: fallback });
      return fallback;
    }

    const shortId = taskId.replace(/^task-/, "");
    const branch = `task/${shortId}`;
    const wtPath = projectWorktreeDir(base, taskId);
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });

    // Clean any stale worktree metadata at target path.
    if (fs.existsSync(wtPath)) {
      try {
        execFileSync("git", ["-C", base, "worktree", "remove", "--force", wtPath], { stdio: "ignore" });
      } catch {
        fs.rmSync(wtPath, { recursive: true, force: true });
      }
    }
    try {
      execFileSync("git", ["-C", base, "worktree", "prune"], { stdio: "ignore" });
    } catch {
      // Ignore prune failures.
    }

    // Reuse existing branch if present, otherwise create at baseHead.
    let branchExists = false;
    try {
      execFileSync("git", ["-C", base, "rev-parse", "--verify", `refs/heads/${branch}`], { stdio: "ignore" });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    try {
      if (branchExists) {
        execFileSync("git", ["-C", base, "worktree", "add", wtPath, branch], {
          stdio: ["ignore", "pipe", "pipe"],
          env: resolveGitCommitEnv(base),
        });
      } else {
        execFileSync("git", ["-C", base, "worktree", "add", "-b", branch, wtPath, baseHead], {
          stdio: ["ignore", "pipe", "pipe"],
          env: resolveGitCommitEnv(base),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MangosteenError("execution_failed", `创建 Worktree 失败: ${sanitizeOutput(msg, 600).text}`);
    }

    ensureLocalWorktreeExclude(wtPath);
    const copiedFiles = copyGitIgnoredConfigs(base, wtPath, projectMeta);

    // Optional setup script (or lightweight node_modules CoW fallback is left to user's setupScript).
    let setupStatus: "ok" | "failed" | "skipped" = "skipped";
    let setupError: string | undefined;
    const setupScript = projectMeta?.worktree?.setupScript?.trim();
    if (setupScript) {
      const res = await runSetupScript(wtPath, base, setupScript);
      setupStatus = res.status;
      setupError = res.error;
      if (res.status === "failed" && !opts.ignoreSetupFailure) {
        // Persist worktree metadata with failure info so user can inspect or retry.
      }
    }

    const wtState: TaskWorktreeState = {
      enabled: true,
      path: canonicalRoot(wtPath),
      branch,
      baseBranch,
      baseHead,
      setupStatus,
      ...(setupError ? { setupError } : {}),
      ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
      recycledAt: undefined,
    };
    await updateTaskMeta(base, taskId, { worktree: wtState });
    return wtState;
  });
}

/**
 * Ensures a task's worktree is physically mounted before running an agent turn.
 * If the worktree was previously recycled because it was idle with zero changes,
 * this transparently remounts a fresh worktree at the latest main HEAD.
 */
export async function ensureTaskWorktreeMounted(projectRoot: string, taskId: string): Promise<{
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
    return { codeRoot: base, worktree: state.worktree, remounted: false };
  }
  if (state.worktree.path && fs.existsSync(state.worktree.path)) {
    return { codeRoot: canonicalRoot(state.worktree.path), worktree: state.worktree, remounted: false };
  }
  const remountedState = await createTaskWorktree(base, taskId, {
    baseBranch: state.worktree.baseBranch ?? undefined,
  });
  return {
    codeRoot: resolveTaskCodeRoot(base, remountedState),
    worktree: remountedState,
    remounted: true,
  };
}

export function parseGitNumstat(codeRoot: string, baseHead: string | null): TaskDiffStats {
  let additions = 0;
  let deletions = 0;
  const touched = new Set<string>();
  try {
    const args = baseHead
      ? ["diff", "--numstat", baseHead, "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"]
      : ["diff", "--numstat", "HEAD", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"];
    const out = gitRun(codeRoot, args);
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
  } catch {
    // Ignore numstat error.
  }

  // Count untracked files as additions.
  try {
    const untracked = execFileSync(
      "git",
      ["-C", codeRoot, "ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"],
      { stdio: ["ignore", "pipe", "ignore"] },
    )
      .toString("utf8")
      .split("\0")
      .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"));
    for (const rel of untracked) {
      touched.add(rel);
      try {
        const full = path.join(codeRoot, rel);
        const st = fs.lstatSync(full);
        if (st.isFile() && st.size <= 512 * 1024) {
          const buf = fs.readFileSync(full);
          if (!buf.includes(0)) {
            const lines = buf.toString("utf8").split("\n").length;
            additions += lines;
          }
        }
      } catch {
        // Ignore single untracked read failure.
      }
    }
  } catch {
    // Ignore untracked listing failure.
  }

  return { additions, deletions, filesChanged: touched.size };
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

/** Compare with incorporated upstream, not the task's creation commit (sync fallback for low-frequency sync callers). */
function taskComparisonBase(codeRoot: string, worktree: TaskWorktreeState): string | null {
  if (worktree.baseBranch) {
    try {
      return execFileSync("git", ["merge-base", "HEAD", `refs/heads/${worktree.baseBranch}`], {
        cwd: codeRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // An origin-only base branch might have no corresponding local ref.
    }
  }
  return worktree.baseHead;
}

/** Compare with incorporated upstream, not the task's creation commit. */
async function taskComparisonBaseAsync(codeRoot: string, worktree: TaskWorktreeState): Promise<string | null> {
  if (worktree.baseBranch) {
    try {
      const res = await execGit(codeRoot, ["merge-base", "HEAD", `refs/heads/${worktree.baseBranch}`]);
      const hash = res.code === 0 ? res.stdout.toString("utf8").trim() : "";
      if (hash) return hash;
    } catch {
      // An origin-only base branch might have no corresponding local ref.
    }
  }
  return worktree.baseHead;
}

export async function inspectTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: { syncIndex?: boolean } = {},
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
      codeTreeHash: null,
      dirty: false,
      aheadCommits: 0,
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
      codeTreeHash: null,
      dirty: false,
      aheadCommits: 0,
      hasUnsavedWork: false,
      diffStats,
      changedFiles: [],
    };
  }

  const snap = await observeGitSnapshot(codeRoot);
  const head = snap?.head || null;
  const baseHead = exists && head ? await taskComparisonBaseAsync(codeRoot, wt) : wt.baseHead;
  const [aheadCommits, numstat] = await Promise.all([
    head && baseHead && head !== baseHead
      ? countCommitsBetween(codeRoot, baseHead, head).catch(() => 0)
      : Promise.resolve(0),
    parseGitNumstatAsync(codeRoot, baseHead),
  ]);
  const { diffStats, changedFiles } = numstat;
  const dirty = Boolean(snap?.dirty);
  const hasUnsavedWork = dirty || aheadCommits > 0;

  if (opts.syncIndex !== false) {
    await updateTaskIndexDiffStats(base, taskId, diffStats).catch(() => {});
  }

  return {
    exists,
    isGitRepo: true,
    codeRoot,
    branch: wt.branch,
    head,
    baseHead,
    codeTreeHash: snap?.fingerprint ?? null,
    dirty,
    aheadCommits,
    hasUnsavedWork,
    diffStats,
    changedFiles,
  };
}

export async function listTaskChangedFiles(projectRoot: string, taskId: string): Promise<string[]> {
  const inspection = await inspectTaskWorktree(projectRoot, taskId, { syncIndex: false });
  return inspection.changedFiles ?? [];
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
  const cleanSig = isClean
    ? createHash("sha256").update(`${head}\0${baseTip}\0${wt.baseHead ?? ""}`).digest("hex").slice(0, 24)
    : null;
  if (cleanSig) {
    const cached = overlapFilesCache.get(cacheKey);
    if (cached && cached.signature === cleanSig) {
      return cached.files;
    }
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
  if (cleanSig) {
    setOverlapCache(cacheKey, { signature: cleanSig, files });
  } else {
    overlapFilesCache.delete(cacheKey);
  }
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

  const inspected: Array<{ id: string; title: string; files: string[] }> = new Array(candidates.length);
  let cursor = 0;
  const maxWorkers = Math.max(1, Math.min(opts.concurrency ?? MAX_OVERLAP_SCAN_CONCURRENCY, candidates.length));
  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const entry = candidates[idx]!;
      try {
        const files = await listTaskOverlapFilesFast(base, entry.id);
        inspected[idx] = { id: entry.id, title: entry.title, files };
      } catch {
        inspected[idx] = { id: entry.id, title: entry.title, files: [] };
      }
    }
  };
  await Promise.all(Array.from({ length: maxWorkers }, () => worker()));

  const fileOwners = new Map<string, Array<{ id: string; title: string }>>();
  for (const item of inspected) {
    for (const file of item.files) {
      const list = fileOwners.get(file);
      if (list) list.push({ id: item.id, title: item.title });
      else fileOwners.set(file, [{ id: item.id, title: item.title }]);
    }
  }

  const perTask = new Map<string, Map<string, { taskTitle: string; files: string[] }>>();
  for (const [file, owners] of fileOwners.entries()) {
    if (owners.length < 2) continue;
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
): Promise<{ committed: boolean; commitHash?: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return { committed: false };
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return { committed: false };
  }
  const wt = canonicalRoot(state.worktree.path);
  return withCodeRootLock(wt, "write", { kind: "worktree:wip", taskId }, () => {
    try {
      execFileSync("git", ["-C", wt, "add", "-A", "--", ".", ":(exclude).mangosteen", ":(exclude).omp/mangosteen"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: resolveGitCommitEnv(wt),
      });
      const staged = gitRun(wt, ["diff", "--cached", "--name-only"]);
      if (!staged) return { committed: false };
      const msg = `wip(${taskId}): ${label}`;
      execFileSync("git", ["-C", wt, "commit", "-m", msg, "--no-verify"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: resolveGitCommitEnv(wt),
      });
      const commitHash = gitRun(wt, ["rev-parse", "HEAD"]);
      return { committed: true, commitHash };
    } catch {
      return { committed: false };
    }
  });
}

export function listTaskWipCheckpoints(projectRoot: string, taskId: string): CommitInfo[] {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) return [];
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return [];
  }
  const wt = canonicalRoot(state.worktree.path);
  const baseHead = taskComparisonBase(wt, state.worktree);
  if (!baseHead) return [];
  try {
    const out = gitRun(wt, [
      "log",
      "--format=%H%x00%h%x00%an%x00%ct%x00%s",
      "-n",
      "30",
      `${baseHead}..HEAD`,
    ]);
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const [hash = "", shortHash = "", author = "", ts = "0", ...subject] = line.split("\0");
        return {
          hash,
          shortHash,
          author,
          at: Number(ts) * 1000,
          subject: subject.join("\0"),
        };
      });
  } catch {
    return [];
  }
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
  return withCodeRootLock(wt, "write", { kind: "worktree:rollback", taskId }, async () => {
    try {
      execFileSync("git", ["-C", wt, "reset", "--hard", targetCommit], {
        stdio: ["ignore", "pipe", "pipe"],
        env: resolveGitCommitEnv(wt),
      });
      execFileSync("git", ["-C", wt, "clean", "-fd", "-e", ".mangosteen", "-e", ".omp/mangosteen"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: resolveGitCommitEnv(wt),
      });
    } catch (err) {
      throw new MangosteenError("execution_failed", `回滚检查点失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    const head = gitRun(wt, ["rev-parse", "HEAD"]);
    const baseHead = await taskComparisonBaseAsync(wt, state.worktree);
    const { diffStats } = await parseGitNumstatAsync(wt, baseHead);
    await updateTaskIndexDiffStats(base, taskId, diffStats);
    return { head, diffStats };
  });
}

/**
 * Safely removes a task's physical worktree directory (and optionally its local branch).
 * Refuses to delete dirty or unmerged work unless `force: true`.
 */
export async function cleanupTaskWorktree(
  projectRoot: string,
  taskId: string,
  opts: { force?: boolean; deleteBranch?: boolean; markRecycled?: boolean } = {},
): Promise<{ cleaned: boolean; hadUnsavedWork: boolean; contentAlreadyLanded?: boolean; reason?: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return { cleaned: false, hadUnsavedWork: false, reason: "no_worktree" };
  }
  const state = readTaskState(base, taskId);
  const wt = state.worktree;
  if (!wt.path && !wt.branch) {
    return { cleaned: false, hadUnsavedWork: false, reason: "no_worktree" };
  }

  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  let contentAlreadyLanded = false;
  if (inspection.hasUnsavedWork && !opts.force) {
    // If working tree is completely clean (no dirty uncommitted edits), check via in-memory
    // merge-tree whether the branch's content has already landed in baseBranch (e.g. squash merge).
    if (!inspection.dirty && wt.branch && wt.baseBranch) {
      contentAlreadyLanded = await isBranchContentLanded(base, wt.baseBranch, wt.branch);
    }
    if (!contentAlreadyLanded) {
      return {
        cleaned: false,
        hadUnsavedWork: true,
        contentAlreadyLanded: false,
        reason: "unsaved_work",
      };
    }
  }

  await withCodeRootLock(base, "write", { kind: "worktree:cleanup", taskId }, () => {
    if (wt.path && fs.existsSync(wt.path)) {
      try {
        execFileSync("git", ["-C", base, "worktree", "remove", "--force", wt.path], {
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        fs.rmSync(wt.path, { recursive: true, force: true });
        try {
          execFileSync("git", ["-C", base, "worktree", "prune"], { stdio: "ignore" });
        } catch {
          // Ignore prune errors.
        }
      }
    }
    if (opts.deleteBranch !== false && wt.branch) {
      try {
        execFileSync("git", ["-C", base, "branch", "-D", wt.branch], { stdio: "ignore" });
      } catch {
        // Ignore if branch was already deleted.
      }
    }
  });

  await updateTaskMeta(base, taskId, {
    worktree: {
      ...wt,
      path: null,
      branch: opts.deleteBranch === false ? wt.branch : null,
      ...(opts.markRecycled ? { recycledAt: Date.now() } : {}),
    },
  });
  await updateTaskIndexDiffStats(base, taskId, { additions: 0, deletions: 0, filesChanged: 0 }).catch(() => {});
  return {
    cleaned: true,
    hadUnsavedWork: contentAlreadyLanded ? false : inspection.hasUnsavedWork,
    ...(contentAlreadyLanded ? { contentAlreadyLanded: true } : {}),
  };
}

/**
 * Level 3 automatic lifecycle: recycles idle zero-change worktrees older than `idleHours`
 * so pure Q&A / stale tasks never bloat disk. Active running task IDs are skipped.
 */
export async function recycleIdleCleanWorktrees(
  projectRoot: string,
  opts: { activeTaskIds?: ReadonlySet<string>; now?: number; overrideIdleHours?: number } = {},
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

  for (const entry of index.tasks) {
    if (!entry.worktreePath) continue;
    if (opts.activeTaskIds?.has(entry.id)) continue;
    if (now - entry.updatedAt < thresholdMs) continue;
    try {
      const res = await cleanupTaskWorktree(base, entry.id, {
        force: false,
        deleteBranch: true,
        markRecycled: true,
      });
      if (res.cleaned) {
        recycled.push(entry.id);
      }
    } catch {
      // Skip individual failures during background sweep.
    }
  }
  return recycled;
}

/**
 * After merging a task into main, fast-forward clean sibling worktrees with zero changes
 * so parallel tasks stay aligned with the latest main commit automatically.
 */
export async function cascadeFastForwardCleanWorktrees(
  projectRoot: string,
  excludeTaskId?: string,
  activeTaskIds?: ReadonlySet<string>,
): Promise<CascadeSyncItemResult[]> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base) || !isGitRepoDir(base)) return [];
  let mainHead: string;
  try {
    mainHead = gitRun(base, ["rev-parse", "HEAD"]);
  } catch {
    return [];
  }

  const index = readTaskIndex(base);
  const results: CascadeSyncItemResult[] = [];
  for (const entry of index.tasks) {
    if (entry.status !== "open" || entry.id === excludeTaskId) continue;
    if (!entry.worktreePath || !fs.existsSync(entry.worktreePath)) continue;
    if (activeTaskIds?.has(entry.id)) continue;

    try {
      const inspection = await inspectTaskWorktree(base, entry.id, { syncIndex: false });
      if (!inspection.head || inspection.head === mainHead) {
        results.push({ taskId: entry.id, status: "up_to_date", behindCount: 0 });
        continue;
      }
      if (inspection.hasUnsavedWork) {
        const behind = await countCommitsBetween(base, inspection.head, mainHead).catch(() => 1);
        results.push({ taskId: entry.id, status: "drifted", behindCount: behind });
        continue;
      }
      await withCodeRootLock(inspection.codeRoot, "write", { kind: "worktree:cascade", taskId: entry.id }, async () => {
        execFileSync("git", ["-C", inspection.codeRoot, "reset", "--hard", mainHead], {
          stdio: ["ignore", "pipe", "pipe"],
          env: resolveGitCommitEnv(inspection.codeRoot),
        });
      });
      const state = readTaskState(base, entry.id);
      await updateTaskMeta(base, entry.id, {
        worktree: { ...state.worktree, baseHead: mainHead },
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
 * Rebases/merges latest local main into a task's worktree branch when requested by the user.
 */
export async function syncTaskWorktreeWithMain(
  projectRoot: string,
  taskId: string,
): Promise<{ synced: boolean; conflict: boolean; head: string; message: string }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持主干同步操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    throw new MangosteenError("not_found", "当前任务没有活跃的 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  const mainHead = gitRun(base, ["rev-parse", "HEAD"]);
  return withCodeRootLock(wt, "write", { kind: "worktree:sync", taskId }, async () => {
    const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
    if (!inspection.hasUnsavedWork) {
      execFileSync("git", ["-C", wt, "reset", "--hard", mainHead], { stdio: "ignore" });
      await updateTaskMeta(base, taskId, { worktree: { ...state.worktree, baseHead: mainHead } });
      return { synced: true, conflict: false, head: mainHead, message: "已快进同步到最新主干" };
    }
    if (inspection.dirty) {
      await commitTaskWipCheckpoint(base, taskId, "pre-sync");
    }
    try {
      execFileSync("git", ["-C", wt, "merge", "--no-edit", mainHead], {
        stdio: ["ignore", "pipe", "pipe"],
        env: resolveGitCommitEnv(wt),
      });
      const head = gitRun(wt, ["rev-parse", "HEAD"]);
      return { synced: true, conflict: false, head, message: "已将最新主干变更合入当前沙箱" };
    } catch {
      try {
        execFileSync("git", ["-C", wt, "merge", "--abort"], { stdio: "ignore" });
      } catch {
        // Ignore abort errors.
      }
      const head = gitRun(wt, ["rev-parse", "HEAD"]);
      return { synced: false, conflict: true, head, message: "与主干存在冲突，已自动中止合并，可在对话中让 Agent 协助解决" };
    }
  });
}
