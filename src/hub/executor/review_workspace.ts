import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteFile, listDirSafe } from "../../core/fs.ts";
import {
  computeCommitContentTreeFingerprint,
  hasMergeCommitsBetween,
  isAncestorCommit,
  resolveSnapshotParentHead,
} from "../../core/git.ts";
import { execGit, isExcludedGitPath, resolveGitCommitEnvAsync, revParseCommit } from "../../core/git/commands.ts";
import { reviewKeys } from "../../core/review_evidence.ts";
import { readTaskStateOrNull, taskRunsDir } from "../../core/task_store.ts";
import {
  captureTaskReviewSnapshot,
  deleteWorktreeSnapshotRef,
  pruneTaskReviewRefs,
  resolveBaseBranchTipAsync,
  reviewRefName,
  taskComparisonBaseAsync,
} from "../../core/task_worktree.ts";
import type { AgentRunRecord, ChangedFile, ReviewReport, TaskDiffStats, TaskState } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { buildReviewPromptWithMetrics } from "../prompt.ts";
import { unavailableReview } from "./review_retry.ts";

type ReviewInput = NonNullable<AgentRunRecord["reviewInput"]>;
type File = { mode: string; name: string; oid: string; size: number };
type Manifest = {
  version: { commit: string; codeTreeHash: string; baselineHead: string; tip: string };
  files: File[];
  diff: string;
  incremental: string;
  prompt: ReturnType<typeof buildReviewPromptWithMetrics>;
};

export interface PreparedReview {
  mode: "direct" | "pinned";
  input: Omit<ReviewInput, "nativeReadOnly">;
  commit: string;
  keys: { requirements: string; scope: string };
  diff: string;
  incremental: string;
  prompt: ReturnType<typeof buildReviewPromptWithMetrics>;
  /** Populated only in pinned-copy mode (`MANGOSTEEN_REVIEW_PINNED_COPY=1` or retrying a legacy snapshot run). */
  manifest?: Manifest;
}

export function isPinnedReviewCopyEnabled(): boolean {
  const raw = (process.env.MANGOSTEEN_REVIEW_PINNED_COPY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const DIFF_CHUNK_MAX_PATHS = 100;
const DIFF_CHUNK_MAX_ARGV_BYTES = 32 * 1024;
const DIFF_CHUNK_TIMEOUT_MS = 30_000;
const FILTERED_SNAPSHOT_SUBJECT = "Filtered review snapshot";
const SOURCE_HEAD_TRAILER_RE = /^Mangosteen-Source-Head:\s*([0-9a-f]{40,64})\s*$/im;

const HIDDEN_REVIEW_SEGMENT_RE =
  /^(?:\.git|\.mangosteen|\.mgs-review|\.omp|node_modules|\.ssh|\.aws|\.config|\.docker|\.kube|\.git-credentials|\.yarnrc(?:\.yml)?|\.gnupg|\.codex|\.claude|\.gemini|\.opencode|\.gcp|\.azure|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|auth\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:key|pem|p12|pfx|p8|jks|keystore))$/i;

export function visibleReviewPath(name: string): boolean {
  return (
    !/[\\:\x00-\x1f\ufffd]/.test(name) &&
    name.split("/").every((part) => Boolean(part && part !== "." && part !== ".." && !HIDDEN_REVIEW_SEGMENT_RE.test(part)))
  );
}

async function git(root: string, args: string[], stdin?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number) {
  const result = await execGit(root, ["--no-replace-objects", "--literal-pathspecs", ...args], timeoutMs, stdin, env);
  if (result.code !== 0) return unavailableReview();
  return result.stdout;
}

// Only plain Git blobs are materialized. No checkout, filters, repository metadata,
// symlinks, submodules, executable bits or shared inodes enter the review directory.
async function listFiles(root: string, commit: string) {
  const entries = (await git(root, ["ls-tree", "-r", "-z", "-l", commit])).toString().split("\0");
  const files: File[] = [];
  const excluded = new Set<string>();
  let total = 0;
  for (const row of entries) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const [mode, kind, oid, bytes] = row.slice(0, tab).split(/\s+/);
    const name = row.slice(tab + 1);
    const size = Number(bytes);
    if (
      kind !== "blob" ||
      !/^100(644|755)$/.test(mode!) ||
      !visibleReviewPath(name) ||
      !Number.isSafeInteger(size) ||
      size > MAX_FILE ||
      total + size > MAX_TOTAL
    ) {
      excluded.add(name);
      continue;
    }
    files.push({ mode: mode!, name, oid: oid!, size });
    total += size;
  }
  return { files, excluded };
}

// Keep only permitted blobs reachable through the review ref, including when
// a private file was staged. The active index and task checkpoints stay untouched.
// Records the source HEAD OID only as message metadata (no `-p` parent link) so
// excluded blobs from parent commits remain unreachable through the review ref.
async function filteredCommit(root: string, files: File[], sourceHead?: string | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-review-index-"));
  try {
    const env = { ...(await resolveGitCommitEnvAsync(root)), GIT_INDEX_FILE: path.join(dir, "index") };
    const index = files.map((f) => `${f.mode} ${f.oid}\t${f.name}\0`).join("");
    await git(root, ["update-index", "-z", "--index-info"], index, env);
    const tree = (await git(root, ["write-tree"], undefined, env)).toString().trim();
    const message =
      sourceHead && /^[0-9a-f]{40,64}$/i.test(sourceHead)
        ? `${FILTERED_SNAPSHOT_SUBJECT}\n\nMangosteen-Source-Head: ${sourceHead}`
        : FILTERED_SNAPSHOT_SUBJECT;
    return (await git(root, ["commit-tree", tree, "-m", message], undefined, env)).toString().trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function resolveReviewSourceHead(root: string, commitOid: string): Promise<string | null> {
  if (!commitOid || !/^[0-9a-f]{7,64}$/i.test(commitOid)) return null;
  const msgRes = await execGit(root, ["log", "-1", "--format=%B", commitOid]).catch(() => null);
  if (msgRes && msgRes.code === 0) {
    const body = msgRes.stdout.toString("utf8");
    if (body.startsWith(FILTERED_SNAPSHOT_SUBJECT)) {
      const match = SOURCE_HEAD_TRAILER_RE.exec(body);
      if (match?.[1]) {
        return revParseCommit(root, match[1]);
      }
      return null;
    }
  }
  return resolveSnapshotParentHead(root, commitOid);
}

function chunkPathspecs(names: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const name of names) {
    const bytes = Buffer.byteLength(name, "utf8") + 1;
    if (
      current.length > 0 &&
      (current.length >= DIFF_CHUNK_MAX_PATHS || currentBytes + bytes > DIFF_CHUNK_MAX_ARGV_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(name);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function streamGitDiffChunk(
  root: string,
  args: string[],
  remainingBytes: number,
): Promise<{ buffer: Buffer; capped: boolean; ok: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", root, "--no-replace-objects", "--literal-pathspecs", ...args], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parts: Buffer[] = [];
    let collected = 0;
    let capped = false;
    let settled = false;
    let timedOut = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ buffer: Buffer.concat(parts), capped, ok });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      finish(false);
    }, DIFF_CHUNK_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (capped || settled) return;
      if (collected + chunk.length > remainingBytes) {
        const take = Math.max(0, remainingBytes - collected);
        if (take > 0) {
          parts.push(chunk.subarray(0, take));
          collected += take;
        }
        capped = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill error.
        }
        return;
      }
      parts.push(chunk);
      collected += chunk.length;
    });

    child.once("error", () => finish(false));
    child.once("close", (code) => {
      if (capped) {
        finish(true);
        return;
      }
      finish(!timedOut && code === 0);
    });
  });
}

async function diff(root: string, from: string, to: string, excluded: Set<string>, extraExcluded: readonly string[] = []) {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
  const [nameStatusRaw, numstatRaw] = await Promise.all([
    git(root, [...args, "--name-status", "-z", from, to, "--"], undefined, undefined, DIFF_CHUNK_TIMEOUT_MS),
    execGit(root, ["--no-replace-objects", "--literal-pathspecs", ...args, "--numstat", "-z", from, to, "--"], DIFF_CHUNK_TIMEOUT_MS).catch(
      () => null,
    ),
  ]);

  const statusByPath = new Map<string, string>();
  const changed: string[] = [];
  const nsTokens = nameStatusRaw.toString("utf8").split("\0");
  for (let i = 0; i + 1 < nsTokens.length; i += 2) {
    const rawStatus = nsTokens[i]?.trim();
    const filePath = nsTokens[i + 1];
    if (!rawStatus || !filePath) continue;
    // Ignore Mangosteen metadata & node_modules excluded from codeTreeHash/snapshots so stripping
    // tracked excluded dirs from the snapshot commit never falsely marks a review partial.
    if (isExcludedGitPath(filePath, extraExcluded)) continue;
    statusByPath.set(filePath, rawStatus.slice(0, 1));
    changed.push(filePath);
  }

  const numstatByPath = new Map<string, { additions?: number; deletions?: number; binary: boolean }>();
  if (numstatRaw && numstatRaw.code === 0) {
    for (const row of numstatRaw.stdout.toString("utf8").split("\0")) {
      if (!row) continue;
      const firstTab = row.indexOf("\t");
      const secondTab = firstTab >= 0 ? row.indexOf("\t", firstTab + 1) : -1;
      if (firstTab < 0 || secondTab < 0) continue;
      const addStr = row.slice(0, firstTab);
      const delStr = row.slice(firstTab + 1, secondTab);
      const filePath = row.slice(secondTab + 1);
      if (!filePath) continue;
      if (addStr === "-" || delStr === "-") {
        numstatByPath.set(filePath, { binary: true });
      } else {
        const additions = Number.parseInt(addStr, 10);
        const deletions = Number.parseInt(delStr, 10);
        numstatByPath.set(filePath, {
          additions: Number.isFinite(additions) ? additions : 0,
          deletions: Number.isFinite(deletions) ? deletions : 0,
          binary: false,
        });
      }
    }
  }

  // Even literal Git pathspecs recurse into directories on file/directory swaps.
  const blocked = new Set(excluded);
  for (const name of changed) {
    if (visibleReviewPath(name) && !excluded.has(name)) continue;
    for (let part = name; part !== "."; part = path.posix.dirname(part)) blocked.add(part);
  }
  const names = changed.filter((name) => !blocked.has(name));
  let partial = names.length !== changed.length;

  const files: ChangedFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const name of names) {
    const stat = numstatByPath.get(name);
    if (stat?.binary) partial = true;
    const additions = stat?.additions;
    const deletions = stat?.deletions;
    if (typeof additions === "number") totalAdditions += additions;
    if (typeof deletions === "number") totalDeletions += deletions;
    files.push({
      path: name,
      status: statusByPath.get(name) ?? "M",
      staged: false,
      unstaged: false,
      ...(typeof additions === "number" ? { additions } : {}),
      ...(typeof deletions === "number" ? { deletions } : {}),
    });
  }
  const diffStats: TaskDiffStats = {
    additions: totalAdditions,
    deletions: totalDeletions,
    filesChanged: files.length,
  };

  let text = "";
  if (names.length) {
    const chunks = chunkPathspecs(names);
    const collectedParts: Buffer[] = [];
    let collectedBytes = 0;
    const budgetBytes = MAX_PATCH_BYTES + 1;
    for (const chunk of chunks) {
      const remaining = budgetBytes - collectedBytes;
      if (remaining <= 0) {
        partial = true;
        break;
      }
      const res = await streamGitDiffChunk(root, [...args, from, to, "--", ...chunk], remaining);
      if (res.buffer.length > 0) {
        collectedParts.push(res.buffer);
        collectedBytes += res.buffer.length;
      }
      if (!res.ok) {
        partial = true;
      }
      if (res.capped || collectedBytes > MAX_PATCH_BYTES) {
        partial = true;
        break;
      }
    }
    const raw = Buffer.concat(collectedParts).toString("utf8");
    const cleaned = sanitizeOutput(raw, MAX_PATCH_BYTES);
    text = cleaned.text;
    partial ||= cleaned.truncated || /^(Binary files |GIT binary patch)/m.test(raw);
  }

  return { names, files, diffStats, text, partial };
}

function findLatestFullReviewForScope(
  task: TaskState,
  scope: string,
  baselineHead: string,
  tip: string,
): ReviewReport | null {
  const candidates: ReviewReport[] = [];
  for (const msg of task.messages) {
    if (msg.reviewReport) candidates.push(msg.reviewReport);
  }
  if (task.latestReview) candidates.push(task.latestReview);

  let best: ReviewReport | null = null;
  for (const report of candidates) {
    const ev = report.evidence;
    if (!ev || !report.reviewedCommit) continue;
    if (
      ev.coverage !== "full" ||
      ev.scope !== scope ||
      ev.baselineHead !== baselineHead ||
      report.reviewedBaseBranchHead !== tip
    ) {
      continue;
    }
    if (
      !best ||
      ev.dispatchSeq > best.evidence!.dispatchSeq ||
      (ev.dispatchSeq === best.evidence!.dispatchSeq && report.reviewedAt > best.reviewedAt)
    ) {
      best = report;
    }
  }
  return best;
}

export function pruneSupersededReviewArtifacts(
  base: string,
  taskId: string,
  preserveRunIds?: Iterable<string>,
): void {
  const state = readTaskStateOrNull(base, taskId);
  if (!state || state.status === "closed") return;

  const keepRefRunIds = new Set<string>(preserveRunIds ?? []);
  const keepManifestRunIds = new Set<string>(preserveRunIds ?? []);

  // 1. Keep any active running review runs.
  for (const run of state.runs) {
    if (run.action === "review" && run.status === "running") {
      keepRefRunIds.add(run.id);
      keepManifestRunIds.add(run.id);
      if (run.reviewInput?.snapshot?.runId) {
        keepRefRunIds.add(run.reviewInput.snapshot.runId);
        keepManifestRunIds.add(run.reviewInput.snapshot.runId);
      }
    }
  }

  // 2. Keep the latest retryable failed review run (matches `resolveReviewRetry` rules).
  const lastNonSummarize = state.runs.filter((r) => r.action !== "summarize" && r.action !== "ask").at(-1);
  if (
    lastNonSummarize &&
    !lastNonSummarize.rewound &&
    lastNonSummarize.action === "review" &&
    lastNonSummarize.status === "failed" &&
    lastNonSummarize.dispatchReason === "slash_review" &&
    lastNonSummarize.reviewInput &&
    !state.runs.some((r) => r.reviewRetry?.retryOfRunId === lastNonSummarize.id)
  ) {
    keepRefRunIds.add(lastNonSummarize.id);
    if (lastNonSummarize.reviewInput.snapshot) {
      keepManifestRunIds.add(lastNonSummarize.id);
      keepRefRunIds.add(lastNonSummarize.reviewInput.snapshot.runId);
      keepManifestRunIds.add(lastNonSummarize.reviewInput.snapshot.runId);
    }
  }

  // 3. Keep one Git ref for the latest full reviewed commit per scope so incremental re-review stays GC-safe.
  const latestFullByScope = new Map<string, ReviewReport>();
  const allReports = [
    ...state.messages.flatMap((m) => (m.reviewReport ? [m.reviewReport] : [])),
    ...(state.latestReview ? [state.latestReview] : []),
  ];
  for (const report of allReports) {
    if (!report.evidence || report.evidence.coverage !== "full" || !report.reviewedCommit) continue;
    const prev = latestFullByScope.get(report.evidence.scope);
    if (!prev || report.evidence.dispatchSeq > prev.evidence!.dispatchSeq) {
      latestFullByScope.set(report.evidence.scope, report);
    }
  }
  for (const report of latestFullByScope.values()) {
    const commit = report.reviewedCommit;
    if (!commit) continue;
    const msgRunId = state.messages.find((m) => m.reviewReport?.id === report.id)?.runId;
    const exactRun = msgRunId ? state.runs.find((r) => r.id === msgRunId && r.reviewInput?.snapshot?.commit === commit) : undefined;
    const matchedRun =
      exactRun ??
      [...state.runs].reverse().find((r) => r.status === "succeeded" && r.reviewInput?.snapshot?.commit === commit) ??
      [...state.runs].reverse().find((r) => r.reviewInput?.snapshot?.commit === commit);
    if (matchedRun?.reviewInput?.snapshot) {
      keepRefRunIds.add(matchedRun.reviewInput.snapshot.runId);
    } else if (msgRunId) {
      keepRefRunIds.add(msgRunId);
    }
  }

  const keepRefs = new Set<string>();
  for (const runId of keepRefRunIds) {
    keepRefs.add(reviewRefName(taskId, runId));
  }
  pruneTaskReviewRefs(base, taskId, keepRefs);

  const runsDir = taskRunsDir(base, taskId);
  if (fs.existsSync(runsDir)) {
    for (const entry of listDirSafe(runsDir)) {
      if (!entry.isFile() || !entry.name.endsWith(".review.json")) continue;
      const runId = entry.name.slice(0, -".review.json".length);
      if (!keepManifestRunIds.has(runId)) {
        try {
          fs.rmSync(path.join(runsDir, entry.name), { force: true });
        } catch {
          // Best-effort manifest cleanup.
        }
      }
    }
  }
}

export async function prepareReview(
  base: string,
  root: string,
  task: TaskState,
  runId: string,
  messageId: string,
  options: Pick<Parameters<typeof buildReviewPromptWithMetrics>[0], "budgetBytes" | "outputLanguage" | "userFocus"> & {
    pinnedCopy?: boolean;
  },
  retry?: ReviewInput,
): Promise<PreparedReview> {
  const { baseBranch, baseRef } = task.worktree;
  const baseHead = await taskComparisonBaseAsync(root, task.worktree);
  const tip = await resolveBaseBranchTipAsync(base, baseBranch, baseRef);
  if (!tip) {
    if (retry) return unavailableReview();
    const label = baseBranch || baseRef || "基线分支";
    throw new MangosteenError(
      "not_found",
      `无法解析审查基线分支（${label}），请确认该分支存在或更新任务基线后再发起审查`,
    );
  }
  const dir = taskRunsDir(base, task.id);
  const usePinnedCopy = retry ? Boolean(retry.snapshot) : (options.pinnedCopy ?? isPinnedReviewCopyEnabled());

  // 1. Pinned-copy retry (legacy or MANGOSTEEN_REVIEW_PINNED_COPY=1 runs with .review.json manifest).
  if (retry && usePinnedCopy) {
    const pin = retry.snapshot;
    if (!pin || retry.baseBranchHead !== tip || retry.baselineHead !== (baseHead ?? tip)) return unavailableReview();
    const file = path.join(dir, `${pin.runId}.review.json`);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return unavailableReview();
    const raw = fs.readFileSync(file, "utf8");
    if (digest(raw) !== pin.manifestHash) return unavailableReview();
    const manifest: Manifest = JSON.parse(raw);
    const v = manifest.version;
    if (
      v.commit !== pin.commit ||
      v.codeTreeHash !== retry.codeTreeHash ||
      v.baselineHead !== retry.baselineHead ||
      v.tip !== tip
    ) {
      return unavailableReview();
    }
    if (Buffer.byteLength(manifest.prompt.prompt) > (options.budgetBytes ?? Infinity)) {
      throw new MangosteenError("invalid_input", "原审查输入超过目标模型窗口，请选择更大窗口的模型");
    }
    return {
      mode: "pinned",
      manifest,
      input: retry,
      commit: pin.commit,
      keys: { requirements: pin.requirements, scope: pin.scope },
      diff: manifest.diff,
      incremental: manifest.incremental,
      prompt: manifest.prompt,
    };
  }

  // 2. Direct-mode retry verifies matching baseBranchHead/baselineHead/codeTreeHash before launching.
  if (retry && !usePinnedCopy) {
    if (retry.baseBranchHead !== tip || retry.baselineHead !== (baseHead ?? tip)) {
      return unavailableReview();
    }
  }

  const capture = await captureTaskReviewSnapshot(base, task.id, runId, { deferPin: true });
  if (!capture.refName || !capture.commitOid) return unavailableReview();
  const commit = capture.commitOid;
  const manifestPath = path.join(dir, `${runId}.review.json`);
  try {
    const baselineHead = baseHead ?? tip;
    if ((await taskComparisonBaseAsync(root, task.worktree)) !== baseHead) {
      if (retry) return unavailableReview();
      throw new MangosteenError("conflict", "捕获期间审查基线已变化，请重试");
    }
    const codeTreeHash = await computeCommitContentTreeFingerprint(root, commit);
    if (!codeTreeHash) return unavailableReview();
    if (retry && codeTreeHash !== retry.codeTreeHash) {
      return unavailableReview();
    }
    const topRes = await execGit(root, ["rev-parse", "--show-toplevel"]).catch(() => null);
    const gitRoot = topRes && topRes.code === 0 && topRes.stdout.toString("utf8").trim()
      ? fs.realpathSync(topRes.stdout.toString("utf8").trim())
      : fs.realpathSync(root);
    const canonicalCodeRoot = fs.realpathSync(root);
    const relBase =
      canonicalCodeRoot !== gitRoot
        ? path.relative(gitRoot, canonicalCodeRoot).split(path.sep).join("/")
        : "";
    const extraExcluded =
      relBase && !relBase.startsWith("..") ? [`${relBase}/.mangosteen`, `${relBase}/.omp/mangosteen`] : [];

    const keys = reviewKeys(task, options.userFocus ?? "");
    const prevFull = findLatestFullReviewForScope(task, keys.scope, baselineHead, tip);

    // 3. Default lightweight zero-copy direct mode: skip full-repo ls-tree, filteredCommit,
    //    /tmp/mgs-review-* materialization, and multi-MB .review.json manifest writes.
    if (!usePinnedCopy) {
      const excluded = new Set<string>();
      const full = await diff(gitRoot, baselineHead, commit, excluded, extraExcluded);
      let previousReviewedCommit: string | undefined;
      let inc: Awaited<ReturnType<typeof diff>> | undefined;
      if (prevFull?.reviewedCommit) {
        try {
          const prevBaseHead = await resolveReviewSourceHead(gitRoot, prevFull.reviewedCommit);
          const currBaseHead = capture.baseHead;
          const validAncestor =
            prevBaseHead && currBaseHead ? await isAncestorCommit(gitRoot, prevBaseHead, currBaseHead) : false;
          const mergedUpstream =
            validAncestor && prevBaseHead && currBaseHead
              ? await hasMergeCommitsBetween(gitRoot, prevBaseHead, currBaseHead)
              : true;
          const baselineStillPrecedesReview =
            !baselineHead || (prevBaseHead ? await isAncestorCommit(gitRoot, baselineHead, prevBaseHead) : false);
          if (validAncestor && !mergedUpstream && baselineStillPrecedesReview) {
            previousReviewedCommit = prevFull.reviewedCommit;
            inc = await diff(gitRoot, previousReviewedCommit, commit, excluded, extraExcluded).catch(() => undefined);
          }
        } catch {
          // Best-effort incremental diff; fall back cleanly to cumulative diff.
        }
      }
      const prompt = buildReviewPromptWithMetrics({
        ...options,
        projectRoot: base,
        codeRoot: root,
        task,
        previousReview: prevFull,
        baselineHead,
        codeTreeHash,
        diffText: full.text,
        changedFiles: full.names,
        changedFileDetails: full.files,
        diffStats: full.diffStats,
        previousReviewedCommit,
        incrementalDiffText: inc?.text,
        incrementalFiles: inc?.names,
        incrementalDiffTruncated: inc?.partial,
      });
      await git(root, ["update-ref", capture.refName, commit]);
      const input: Omit<ReviewInput, "nativeReadOnly"> = retry
        ? {
            sourceMessageId: retry.sourceMessageId,
            baselineHead: retry.baselineHead,
            codeTreeHash: retry.codeTreeHash,
            baseBranchHead: retry.baseBranchHead,
          }
        : {
            sourceMessageId: messageId,
            baselineHead,
            codeTreeHash,
            baseBranchHead: tip,
          };
      return {
        mode: "direct",
        input,
        commit,
        keys,
        diff: full.text,
        incremental: inc?.text ?? "",
        prompt,
      };
    }

    // 4. Opt-in pinned-copy mode (`MANGOSTEEN_REVIEW_PINNED_COPY=1`): full-repo blob manifest + temp copy.
    const { files, excluded } = await listFiles(gitRoot, commit);
    const full = await diff(gitRoot, baselineHead, commit, excluded, extraExcluded);
    let previousReviewedCommit: string | undefined;
    let inc: Awaited<ReturnType<typeof diff>> | undefined;
    if (prevFull?.reviewedCommit) {
      try {
        const prevBaseHead = await resolveReviewSourceHead(gitRoot, prevFull.reviewedCommit);
        const currBaseHead = capture.baseHead;
        const validAncestor =
          prevBaseHead && currBaseHead ? await isAncestorCommit(gitRoot, prevBaseHead, currBaseHead) : false;
        const mergedUpstream =
          validAncestor && prevBaseHead && currBaseHead
            ? await hasMergeCommitsBetween(gitRoot, prevBaseHead, currBaseHead)
            : true;
        const baselineStillPrecedesReview =
          !baselineHead || (prevBaseHead ? await isAncestorCommit(gitRoot, baselineHead, prevBaseHead) : false);
        if (validAncestor && !mergedUpstream && baselineStillPrecedesReview) {
          previousReviewedCommit = prevFull.reviewedCommit;
          inc = await diff(gitRoot, previousReviewedCommit, commit, excluded, extraExcluded).catch(() => undefined);
        }
      } catch {
        // Best-effort incremental diff; fall back cleanly to cumulative diff.
      }
    }
    const coverage = full.partial ? "partial" : "full";
    const prompt = buildReviewPromptWithMetrics({
      ...options,
      projectRoot: base,
      codeRoot: ".",
      task,
      previousReview: prevFull,
      baselineHead,
      codeTreeHash,
      pinnedCoverage: coverage,
      diffText: full.text,
      changedFiles: full.names,
      changedFileDetails: full.files,
      diffStats: full.diffStats,
      previousReviewedCommit,
      incrementalDiffText: inc?.text,
      incrementalFiles: inc?.names,
      incrementalDiffTruncated: inc?.partial,
    });
    const pinned = excluded.size ? await filteredCommit(gitRoot, files, capture.baseHead) : commit;
    await git(root, ["update-ref", capture.refName, pinned]);
    const version = { commit: pinned, codeTreeHash, baselineHead, tip };
    const manifest: Manifest = { version, files, diff: full.text, incremental: inc?.text ?? "", prompt };
    const raw = JSON.stringify(manifest);
    atomicWriteFile(manifestPath, raw);
    const input: Omit<ReviewInput, "nativeReadOnly"> = {
      sourceMessageId: messageId,
      baselineHead,
      codeTreeHash,
      baseBranchHead: tip,
      snapshot: { runId, commit: pinned, coverage, ...keys, manifestHash: digest(raw) },
    };
    return {
      mode: "pinned",
      manifest,
      input,
      commit: pinned,
      keys,
      diff: full.text,
      incremental: inc?.text ?? "",
      prompt,
    };
  } catch (err) {
    deleteWorktreeSnapshotRef(root, capture.refName);
    if (usePinnedCopy) {
      fs.rmSync(manifestPath, { force: true });
    }
    throw err;
  }
}

export async function materializeReview(
  root: string,
  taskId: string,
  review: PreparedReview,
) {
  const { manifest, input } = review;
  const pin = input.snapshot;
  if (!manifest || !pin) return unavailableReview();
  const topRes = await execGit(root, ["rev-parse", "--show-toplevel"]).catch(() => null);
  const gitRoot =
    topRes && topRes.code === 0 && topRes.stdout.toString("utf8").trim()
      ? fs.realpathSync(topRes.stdout.toString("utf8").trim())
      : fs.realpathSync(root);
  const ref = reviewRefName(taskId, pin.runId);
  if ((await revParseCommit(gitRoot, ref)) !== pin.commit) return unavailableReview();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mgs-review-")));
  const dispose = () => {
    try {
      fs.rmSync(cwd, { force: true, recursive: true, maxRetries: 2 });
    } catch {
      // Cleanup failure must not strand a run or its workspace lock.
      console.warn("Unable to remove temporary review directory", cwd);
    }
  };
  const hashes = new Map<string, string>();
  const put = (name: string, data: Buffer) => {
    const target = path.join(cwd, name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, data, { flag: "wx", mode: 0o400 });
    hashes.set(name, createHash("sha256").update(data).digest("hex"));
  };
  try {
    const files = manifest.files;
    // Re-derive eligibility on retries so a stale or altered file list cannot widen visibility.
    const allowed = await listFiles(gitRoot, pin.commit);
    if (allowed.excluded.size || JSON.stringify(allowed.files) !== JSON.stringify(files)) return unavailableReview();
    for (let i = 0; i < files.length; ) {
      let bytes = 0;
      const start = i;
      while (i < files.length && bytes + files[i]!.size < 12 * 1024 * 1024 && i - start < 1024) {
        bytes += files[i++]!.size;
      }
      if (i === start) return unavailableReview();
      const batch = files.slice(start, i);
      const blobs = await git(gitRoot, ["cat-file", "--batch"], batch.map((f) => f.oid + "\n").join(""));
      let offset = 0;
      for (const file of batch) {
        const end = blobs.indexOf(10, offset);
        if (!visibleReviewPath(file.name) || blobs.toString("ascii", offset, end) !== `${file.oid} blob ${file.size}`) {
          return unavailableReview();
        }
        put(file.name, blobs.subarray(end + 1, end + 1 + file.size));
        offset = end + file.size + 2;
      }
    }
    put(".mgs-review/changes.patch", Buffer.from(manifest.diff));
    if (manifest.incremental) put(".mgs-review/incremental.patch", Buffer.from(manifest.incremental));
    return {
      cwd,
      dispose,
      intact() {
        try {
          const entries = fs.readdirSync(cwd, { recursive: true, withFileTypes: true });
          if (entries.filter((e) => !e.isDirectory()).length !== hashes.size) return false;
          for (const [name, hash] of hashes) {
            const file = path.join(cwd, name);
            if (
              !fs.lstatSync(file).isFile() ||
              fs.realpathSync(file) !== file ||
              createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== hash
            ) {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
