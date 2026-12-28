import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteFile } from "../../core/fs.ts";
import { computeCommitContentTreeFingerprint } from "../../core/git.ts";
import { execGit, resolveGitCommitEnvAsync, revParseCommit } from "../../core/git/commands.ts";
import { reviewKeys } from "../../core/review_evidence.ts";
import { taskRunsDir } from "../../core/task_store.ts";
import { captureTaskReviewSnapshot, deleteWorktreeSnapshotRef, resolveBaseBranchTipAsync, taskComparisonBaseAsync } from "../../core/task_worktree.ts";
import type { AgentRunRecord, TaskState } from "../../core/types.ts";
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
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

export function visibleReviewPath(name: string) {
  return !/[\\:\x00-\x1f\ufffd]/.test(name) && name.split("/").every(part =>
    part && part !== "." && part !== ".." &&
    !/^(?:\.git|\.mangosteen|\.mgs-review|\.omp|node_modules|\.ssh|\.aws|\.config|\.docker|\.kube|\.git-credentials|\.yarnrc(?:\.yml)?|\.gnupg|\.codex|\.claude|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i.test(part));
}

async function git(root: string, args: string[], stdin?: string, env?: NodeJS.ProcessEnv) {
  const result = await execGit(root, ["--no-replace-objects", "--literal-pathspecs", ...args], undefined, stdin, env);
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
    if (kind !== "blob" || !/^100(644|755)$/.test(mode!) || !visibleReviewPath(name) ||
        !Number.isSafeInteger(size) || size > MAX_FILE || total + size > MAX_TOTAL) {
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
async function filteredCommit(root: string, files: File[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-review-index-"));
  try {
    const env = { ...await resolveGitCommitEnvAsync(root), GIT_INDEX_FILE: path.join(dir, "index") };
    const index = files.map(f => `${f.mode} ${f.oid}\t${f.name}\0`).join("");
    await git(root, ["update-index", "-z", "--index-info"], index, env);
    const tree = (await git(root, ["write-tree"], undefined, env)).toString().trim();
    return (await git(root, ["commit-tree", tree, "-m", "Filtered review snapshot"], undefined, env)).toString().trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function diff(root: string, from: string, to: string, excluded: Set<string>) {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
  const changed = (await git(root, [...args, "--name-only", "-z", from, to, "--"])).toString().split("\0").filter(Boolean);
  // Even literal Git pathspecs recurse into directories on file/directory swaps.
  const blocked = new Set(excluded);
  for (const name of changed) {
    if (visibleReviewPath(name) && !excluded.has(name)) continue;
    for (let part = name; part !== "."; part = path.posix.dirname(part)) blocked.add(part);
  }
  const names = changed.filter(name => !blocked.has(name));
  let partial = names.length !== changed.length;
  let text = "";
  if (names.length) {
    try {
      const raw = (await git(root, [...args, from, to, "--", ...names])).toString();
      const cleaned = sanitizeOutput(raw, 2 * 1024 * 1024);
      text = cleaned.text;
      partial ||= cleaned.truncated || /^(Binary files |GIT binary patch)/m.test(raw);
    } catch {
      partial = true;
    }
  }
  return { names, text, partial };
}

/** Read only named regular blobs from an existing checkpoint. Never consult the live checkout. */
export async function checkpointTexts(root: string, commit: string, paths: string[]) {
  if (!paths.length) return [];
  const entries = (await git(root, ["ls-tree", "-z", "-l", commit, "--", ...paths])).toString().split("\0");
  const byName = new Map<string, File>();
  for (const row of entries) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    if (tab < 0) continue;
    const [mode, kind, oid, bytes] = row.slice(0, tab).split(/\s+/);
    const name = row.slice(tab + 1);
    const size = Number(bytes);
    if (kind !== "blob" || !/^100(644|755)$/.test(mode!) || !visibleReviewPath(name) ||
        !Number.isSafeInteger(size) || size < 0) {
      continue;
    }
    byName.set(name, { mode: mode!, name, oid: oid!, size });
  }
  let remaining = 32 * 1024;
  const result = [];
  for (const name of paths) {
    if (!visibleReviewPath(name)) {
      throw new MangosteenError("forbidden", "授权文件不可见或文本总量超过 32 KiB");
    }
    const file = byName.get(name);
    if (!file || file.size > remaining) {
      throw new MangosteenError("forbidden", "授权文件不可见或文本总量超过 32 KiB");
    }
    const raw = await git(root, ["cat-file", "blob", file.oid]);
    if (raw.length !== file.size || raw.includes(0) || !Buffer.from(raw.toString("utf8")).equals(raw)) {
      throw new MangosteenError("invalid_input", "只读委派仅接受 UTF-8 文本");
    }
    result.push({ path: name, text: raw.toString("utf8") });
    remaining -= file.size;
  }
  return result;
}

export async function prepareReview(
  base: string, root: string, task: TaskState, runId: string, messageId: string,
  options: Pick<Parameters<typeof buildReviewPromptWithMetrics>[0], "budgetBytes" | "outputLanguage" | "userFocus">,
  retry?: ReviewInput,
) {
  const { baseBranch, baseRef } = task.worktree;
  const baseHead = await taskComparisonBaseAsync(root, task.worktree);
  const tip = await resolveBaseBranchTipAsync(base, baseBranch, baseRef);
  if (!tip) return unavailableReview();
  const dir = taskRunsDir(base, task.id);
  if (retry) {
    const pin = retry.snapshot;
    if (!pin || retry.baseBranchHead !== tip || retry.baselineHead !== (baseHead ?? tip)) return unavailableReview();
    const file = path.join(dir, `${pin.runId}.review.json`);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return unavailableReview();
    const raw = fs.readFileSync(file, "utf8");
    if (digest(raw) !== pin.manifestHash) return unavailableReview();
    const manifest: Manifest = JSON.parse(raw);
    const v = manifest.version;
    if (v.commit !== pin.commit || v.codeTreeHash !== retry.codeTreeHash ||
        v.baselineHead !== retry.baselineHead || v.tip !== tip) return unavailableReview();
    if (Buffer.byteLength(manifest.prompt.prompt) > (options.budgetBytes ?? Infinity)) {
      throw new MangosteenError("invalid_input", "原审查输入超过目标模型窗口，请选择更大窗口的模型");
    }
    return { manifest, input: retry };
  }
  const capture = await captureTaskReviewSnapshot(base, task.id, runId, { deferPin: true });
  if (!capture.refName || !capture.commitOid) return unavailableReview();
  const commit = capture.commitOid;
  try {
    const baselineHead = baseHead ?? tip;
    if (await taskComparisonBaseAsync(root, task.worktree) !== baseHead) {
      throw new MangosteenError("conflict", "捕获期间审查基线已变化，请重试");
    }
    const codeTreeHash = await computeCommitContentTreeFingerprint(root, commit);
    if (!codeTreeHash) return unavailableReview();
    const { files, excluded } = await listFiles(root, commit);
    const full = await diff(root, baselineHead, commit, excluded);
    const keys = reviewKeys(task);
    const prev = task.latestReview;
    const previousReviewedCommit = prev?.evidence?.scope === keys.scope && prev.evidence.baselineHead === baselineHead && prev.reviewedBaseBranchHead === tip
      ? prev.reviewedCommit : undefined;
    const inc = previousReviewedCommit
      ? await diff(root, previousReviewedCommit, commit, excluded).catch(() => undefined) : undefined;
    const coverage = full.partial ? "partial" : "full";
    const prompt = buildReviewPromptWithMetrics({
      ...options, projectRoot: base, codeRoot: ".", task, baselineHead, codeTreeHash,
      pinnedCoverage: coverage, diffText: full.text, changedFiles: full.names,
      previousReviewedCommit, incrementalDiffText: inc?.text, incrementalFiles: inc?.names,
      incrementalDiffTruncated: inc?.partial,
    });
    const pinned = excluded.size ? await filteredCommit(root, files) : commit;
    await git(root, ["update-ref", capture.refName, pinned]);
    const version = { commit: pinned, codeTreeHash, baselineHead, tip };
    const manifest: Manifest = { version, files, diff: full.text, incremental: inc?.text ?? "", prompt };
    const raw = JSON.stringify(manifest);
    atomicWriteFile(path.join(dir, `${runId}.review.json`), raw);
    const input: Omit<ReviewInput, "nativeReadOnly"> = {
      sourceMessageId: messageId, baselineHead, codeTreeHash, baseBranchHead: tip,
      snapshot: { runId, commit: pinned, coverage, ...keys, manifestHash: digest(raw) },
    };
    return { manifest, input };
  } catch (err) {
    deleteWorktreeSnapshotRef(root, capture.refName);
    throw err;
  }
}

export async function materializeReview(root: string, taskId: string, review: Awaited<ReturnType<typeof prepareReview>>) {
  const { manifest, input } = review;
  const pin = input.snapshot!;
  const ref = `refs/mangosteen/reviews/${taskId}/${pin.runId}`;
  if (await revParseCommit(root, ref) !== pin.commit) return unavailableReview();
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
    const allowed = await listFiles(root, pin.commit);
    if (allowed.excluded.size || JSON.stringify(allowed.files) !== JSON.stringify(files)) return unavailableReview();
    for (let i = 0; i < files.length;) {
      let bytes = 0;
      const start = i;
      while (i < files.length && bytes + files[i]!.size < 12 * 1024 * 1024 && i - start < 1024) {
        bytes += files[i++]!.size;
      }
      if (i === start) return unavailableReview();
      const batch = files.slice(start, i);
      const blobs = await git(root, ["cat-file", "--batch"], batch.map(f => f.oid + "\n").join(""));
      let offset = 0;
      for (const file of batch) {
        const end = blobs.indexOf(10, offset);
        if (!visibleReviewPath(file.name) || blobs.toString("ascii", offset, end) !== `${file.oid} blob ${file.size}`) return unavailableReview();
        put(file.name, blobs.subarray(end + 1, end + 1 + file.size));
        offset = end + file.size + 2;
      }
    }
    put(".mgs-review/changes.patch", Buffer.from(manifest.diff));
    if (manifest.incremental) put(".mgs-review/incremental.patch", Buffer.from(manifest.incremental));
    return {
      cwd, dispose,
      intact() {
        try {
          const entries = fs.readdirSync(cwd, { recursive: true, withFileTypes: true });
          if (entries.filter(e => !e.isDirectory()).length !== hashes.size) return false;
          for (const [name, hash] of hashes) {
            const file = path.join(cwd, name);
            if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file ||
                createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== hash) return false;
          }
          return true;
        } catch { return false; }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
