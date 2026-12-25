import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalRoot } from "../fs.ts";
import {
  type ChangedFile,
  type CommitInfo,
  type DiffEvidenceStatus,
  type GitObservation,
  type TaskDiffStats,
} from "../types.ts";
import { EXCLUDE_PATHSPECS, execGit, parsePorcelainZ, resolveGitToplevel } from "./commands.ts";
import { observeGitSnapshotWithEntries } from "./snapshot.ts";

const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** Files whose patch body the existing renderer deliberately omits (binary payloads, oversized untracked files). */
export function detectOmittedDiffContent(diff: string): { binaryFiles: string[]; omittedFiles: string[] } {
  const binary = new Set<string>();
  const omitted = new Set<string>();
  let currentFile = "";
  for (const line of diff.split("\n")) {
    const gitHeader = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (gitHeader) {
      currentFile = gitHeader[2]!;
      continue;
    }
    if (/^\+\[untracked file \d+ bytes omitted\]$/.test(line) && currentFile) {
      omitted.add(currentFile);
      continue;
    }
    const binaryHeader = /^Binary files (?:\/dev\/null|a\/(\S+)) and (?:\/dev\/null|b\/(\S+)) differ$/.exec(line);
    if (binaryHeader) {
      binary.add(binaryHeader[1] ?? binaryHeader[2] ?? currentFile);
    }
  }
  return { binaryFiles: [...binary].filter(Boolean).sort(), omittedFiles: [...omitted].sort() };
}

/** Parses `git diff --name-status -z` output: status, then one (or two for R/C) NUL-terminated paths. */
function parseNameStatusZ(buf: Buffer): Array<{ status: string; path: string }> {
  const tokens = buf.toString("utf8").split("\0");
  const out: Array<{ status: string; path: string }> = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i] ?? "";
    i += 1;
    if (!status) continue;
    const code = status[0]!;
    if (code === "R" || code === "C") {
      const newPath = tokens[i + 1] ?? "";
      i += 2;
      if (newPath) out.push({ status: code, path: newPath });
      continue;
    }
    const filePath = tokens[i] ?? "";
    i += 1;
    if (filePath) out.push({ status: code, path: filePath });
  }
  return out;
}

/** Parses `git diff --numstat -z` output, including rename/copy records (`add\tdel\t\0old\0new\0`). */
function parseNumstatZ(buf: Buffer): {
  totals: { additions: number; deletions: number };
  perFile: Map<string, { additions?: number; deletions?: number }>;
} {
  const tokens = buf.toString("utf8").split("\0");
  const perFile = new Map<string, { additions?: number; deletions?: number }>();
  let additions = 0;
  let deletions = 0;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    i += 1;
    if (!token) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    let filePath = token.slice(secondTab + 1);
    if (!filePath) {
      // Rename/copy format: `add\tdel\t\0oldPath\0newPath\0`
      filePath = tokens[i + 1] ?? "";
      i += 2;
    }
    if (!filePath) continue;
    const addNum = addStr !== "-" ? Number(addStr) : Number.NaN;
    const delNum = delStr !== "-" ? Number(delStr) : Number.NaN;
    const hasAdd = Number.isFinite(addNum);
    const hasDel = Number.isFinite(delNum);
    if (hasAdd) additions += addNum;
    if (hasDel) deletions += delNum;
    perFile.set(filePath, {
      ...(hasAdd ? { additions: addNum } : {}),
      ...(hasDel ? { deletions: delNum } : {}),
    });
  }
  return { totals: { additions, deletions }, perFile };
}

export function createEmptyGitObservation(overrides: Partial<GitObservation> = {}): GitObservation {
  return {
    isGitRepo: true,
    head: "",
    fingerprint: null,
    dirty: false,
    files: [],
    filesScope: "none",
    diff: "",
    diffBytes: 0,
    diffTruncated: false,
    diffStatus: "empty",
    diffReason: null,
    binaryFiles: [],
    omittedFiles: [],
    baselineRequested: null,
    baselineHead: null,
    baselineAvailable: true,
    commits: [],
    capturedAt: Date.now(),
    ...overrides,
  };
}

function formatUntrackedDiff(base: string, relPath: string): string {
  const full = path.join(base, relPath);
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) return "";
    if (stat.size > 64 * 1024) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[untracked file ${stat.size} bytes omitted]\n`;
    }
    const bytes = fs.readFileSync(full);
    if (bytes.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`;
    }
    const content = bytes.toString("utf8");
    const lines = content.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const body = lines.map((line) => `+${line}`).join("\n");
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.max(1, lines.length)} @@\n${body}\n`;
  } catch {
    return "";
  }
}

/** Collects current git snapshot, changed files, commits since baseline, and unified diff. */
export async function observeGitChanges(
  root: string,
  options: { sinceHead?: string | null; maxDiffBytes?: number; includeDiff?: boolean; includeCommits?: boolean } = {},
): Promise<GitObservation> {
  const base = canonicalRoot(root);
  const capturedAt = Date.now();
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const includeDiff = options.includeDiff !== false;
  const includeCommits = options.includeCommits !== false;
  const empty = (
    overrides: Partial<GitObservation>,
  ): GitObservation => ({
    isGitRepo: true,
    head: "",
    fingerprint: null,
    dirty: false,
    files: [],
    filesScope: "none",
    diff: "",
    diffBytes: 0,
    diffTruncated: false,
    diffStatus: "unavailable",
    diffReason: null,
    binaryFiles: [],
    omittedFiles: [],
    baselineRequested: options.sinceHead ?? null,
    baselineHead: null,
    baselineAvailable: false,
    commits: [],
    capturedAt,
    ...overrides,
  });

  const observed = await observeGitSnapshotWithEntries(base);
  if (!observed) {
    return empty({
      isGitRepo: false,
      diffReason: "代码根目录不是 Git 仓库，无法采集 Diff",
    });
  }
  const { snapshot, entries } = observed;

  const sinceHead = options.sinceHead && /^[0-9a-f]{7,64}$/i.test(options.sinceHead) ? options.sinceHead : null;
  let validBaseRef: string | null = null;
  if (sinceHead) {
    const verify = await execGit(base, ["rev-parse", "--verify", `${sinceHead}^{commit}`]);
    if (verify.code === 0) validBaseRef = verify.stdout.toString("utf8").trim();
  }

  if (sinceHead && !validBaseRef) {
    return empty({
      head: snapshot.head,
      fingerprint: snapshot.fingerprint,
      dirty: snapshot.dirty,
      diffReason: `基线 ${sinceHead.slice(0, 12)} 在当前仓库中不可用，无法生成基线相对 Diff`,
    });
  }

  // Run name-status, numstat, unified diff, and commit log in parallel when requested.
  const [nameRes, numstatRes, diffRes, logRes] = await Promise.all([
    validBaseRef
      ? execGit(base, ["diff", "--name-status", "-z", validBaseRef, "--", ".", ...EXCLUDE_PATHSPECS])
      : Promise.resolve(null),
    validBaseRef
      ? execGit(base, ["diff", "--numstat", "-z", validBaseRef, "--", ".", ...EXCLUDE_PATHSPECS])
      : snapshot.head
        ? execGit(base, ["diff", "--numstat", "-z", "HEAD", "--", ".", ...EXCLUDE_PATHSPECS])
        : execGit(base, ["diff", "--numstat", "-z", "--cached", "--", ".", ...EXCLUDE_PATHSPECS]),
    includeDiff
      ? validBaseRef
        ? execGit(base, ["diff", validBaseRef, "--", ".", ...EXCLUDE_PATHSPECS])
        : snapshot.head
          ? execGit(base, ["diff", "HEAD", "--", ".", ...EXCLUDE_PATHSPECS])
          : execGit(base, ["diff", "--cached", "--", ".", ...EXCLUDE_PATHSPECS])
      : Promise.resolve(null),
    includeCommits && validBaseRef && snapshot.head && validBaseRef !== snapshot.head
      ? execGit(base, ["log", "--format=%H%x00%h%x00%an%x00%ct%x00%s", "-n", "30", `${validBaseRef}..HEAD`])
      : Promise.resolve(null),
  ]);

  const numstat =
    numstatRes && numstatRes.code === 0
      ? parseNumstatZ(numstatRes.stdout)
      : { totals: { additions: 0, deletions: 0 }, perFile: new Map<string, { additions?: number; deletions?: number }>() };
  const hasUntracked = entries.some((entry) => entry.xy === "??");
  const gitRootForUntracked = hasUntracked ? await resolveGitToplevel(base) : base;

  const files = new Map<string, ChangedFile>();
  if (nameRes && nameRes.code === 0) {
    for (const entry of parseNameStatusZ(nameRes.stdout)) {
      const counts = numstat.perFile.get(entry.path);
      files.set(entry.path, {
        path: entry.path,
        status: entry.status,
        staged: false,
        unstaged: false,
        ...(counts?.additions !== undefined ? { additions: counts.additions } : {}),
        ...(counts?.deletions !== undefined ? { deletions: counts.deletions } : {}),
      });
    }
  }
  for (const entry of entries) {
    const staged = entry.xy[0] !== " " && entry.xy[0] !== "?";
    const unstaged = entry.xy[1] !== " ";
    const existing = files.get(entry.path);
    const counts = numstat.perFile.get(entry.path);
    if (existing) {
      files.set(entry.path, {
        ...existing,
        staged,
        unstaged,
        ...(counts?.additions !== undefined ? { additions: counts.additions } : {}),
        ...(counts?.deletions !== undefined ? { deletions: counts.deletions } : {}),
      });
    } else {
      let untrackedAdd: number | undefined;
      let untrackedDel: number | undefined;
      if (entry.xy === "??" && !counts) {
        try {
          const full = path.join(gitRootForUntracked, entry.path);
          const st = fs.lstatSync(full);
          if (st.isFile() && !st.isSymbolicLink() && st.size <= 512 * 1024) {
            const buf = fs.readFileSync(full);
            if (!buf.includes(0)) {
              const lines = buf.toString("utf8").split("\n");
              if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
              untrackedAdd = lines.length;
              untrackedDel = 0;
            }
          }
        } catch {
          // Ignore single untracked file read failure.
        }
      }
      files.set(entry.path, {
        path: entry.path,
        status: entry.xy === "??" ? "??" : entry.xy.trim() || "M",
        staged,
        unstaged,
        ...(counts?.additions !== undefined
          ? { additions: counts.additions }
          : untrackedAdd !== undefined
            ? { additions: untrackedAdd }
            : {}),
        ...(counts?.deletions !== undefined
          ? { deletions: counts.deletions }
          : untrackedDel !== undefined
            ? { deletions: untrackedDel }
            : {}),
      });
    }
  }
  const fileList = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));

  let diffChunks: string[] = [];
  let diffReason: string | null = null;
  if (includeDiff && diffRes) {
    if (diffRes.code === 0) {
      const text = diffRes.stdout.toString("utf8");
      if (text) diffChunks.push(text);
    } else if (validBaseRef) {
      diffReason = "基线相对 diff 生成失败";
    } else if (snapshot.head) {
      diffReason = "工作区 diff 生成失败";
    } else {
      diffReason = "暂存区 diff 生成失败";
    }

    if (hasUntracked) {
      for (const entry of entries) {
        if (entry.xy === "??") {
          const patch = formatUntrackedDiff(gitRootForUntracked, entry.path);
          if (patch) diffChunks.push(patch);
        }
      }
    }
  }

  const combinedDiff = includeDiff ? diffChunks.join(diffChunks.length > 1 ? "\n" : "") : "";
  const boundedDiff = includeDiff ? truncateUtf8(combinedDiff, maxDiffBytes) : { text: "", truncated: false };
  const omitted = includeDiff ? detectOmittedDiffContent(boundedDiff.text) : { binaryFiles: [], omittedFiles: [] };

  const commits: CommitInfo[] = [];
  if (logRes && logRes.code === 0) {
    for (const line of logRes.stdout.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const [hash = "", shortHash = "", author = "", ts = "0", ...subjectParts] = line.split("\0");
      commits.push({
        hash,
        shortHash,
        author,
        at: Number(ts) * 1000,
        subject: subjectParts.join("\0"),
      });
    }
  }

  const diffText = diffReason ? "" : boundedDiff.text;
  const diffStatus: DiffEvidenceStatus = !includeDiff ? "empty" : diffReason ? "unavailable" : diffText ? "captured" : "empty";

  return {
    isGitRepo: true,
    head: snapshot.head,
    fingerprint: snapshot.fingerprint,
    dirty: snapshot.dirty,
    files: fileList,
    filesScope: validBaseRef ? "baseline-relative" : "worktree",
    diff: diffText,
    diffBytes: Buffer.byteLength(diffText, "utf8"),
    diffTruncated: diffStatus === "captured" ? boundedDiff.truncated : false,
    diffStatus,
    diffReason,
    binaryFiles: diffStatus === "captured" ? omitted.binaryFiles : [],
    omittedFiles: diffStatus === "captured" ? omitted.omittedFiles : [],
    baselineRequested: sinceHead,
    baselineHead: validBaseRef,
    baselineAvailable: sinceHead ? validBaseRef !== null : true,
    commits,
    capturedAt,
  };
}

/** Captures an exact bounded incremental diff from `fromCommit` to the current working tree (excluding .mangosteen). */
export async function observeIncrementalDiff(
  root: string,
  fromCommit: string,
  maxDiffBytes = 48 * 1024,
): Promise<{ ok: boolean; files: string[]; diff: string; truncated: boolean }> {
  const base = canonicalRoot(root);
  if (!fromCommit || !/^[0-9a-f]{7,64}$/i.test(fromCommit)) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const verify = await execGit(base, ["rev-parse", "--verify", `${fromCommit}^{commit}`]);
  if (verify.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const incExcludes = [...EXCLUDE_PATHSPECS, ":(exclude)node_modules"];
  const nameRes = await execGit(base, [
    "diff",
    "--name-only",
    "-z",
    fromCommit,
    "--",
    ".",
    ...incExcludes,
  ]);
  const diffRes = await execGit(base, ["diff", "--no-color", fromCommit, "--", ".", ...incExcludes]);
  if (diffRes.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const files = new Set<string>(
    nameRes.code === 0
      ? nameRes.stdout
          .toString("utf8")
          .split("\0")
          .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"))
      : [],
  );
  const chunks: string[] = [];
  const baseDiff = diffRes.stdout.toString("utf8");
  if (baseDiff) chunks.push(baseDiff);

  const statusRes = await execGit(base, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]);
  const entries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  const untracked = entries.filter(
    (e) => e.xy === "??" && e.path && e.path !== "node_modules" && !e.path.startsWith("node_modules/"),
  );
  if (untracked.length > 0) {
    const gitRoot = await resolveGitToplevel(base);
    for (const entry of untracked) {
      files.add(entry.path);
      const patch = formatUntrackedDiff(gitRoot, entry.path);
      if (patch) chunks.push(patch);
    }
  }
  const combined = chunks.join(chunks.length > 1 ? "\n" : "");
  const bounded = truncateUtf8(combined, maxDiffBytes);
  return {
    ok: true,
    files: Array.from(files).sort(),
    diff: bounded.text,
    truncated: bounded.truncated,
  };
}

/**
 * Resolves the real branch `HEAD` commit underlying a snapshot commit.
 * For synthetic working-tree snapshots (`mgs-wip-snapshot` created by `captureWorkingTreeTreeOid`),
 * returns `commitOid^1`; for real branch commits, returns `commitOid` itself.
 */
export async function resolveSnapshotParentHead(root: string, commitOid: string): Promise<string | null> {
  const base = canonicalRoot(root);
  if (!commitOid || !/^[0-9a-f]{7,64}$/i.test(commitOid)) return null;
  const subjRes = await execGit(base, ["log", "-1", "--format=%s", commitOid]);
  if (subjRes.code !== 0) return null;
  const subject = subjRes.stdout.toString("utf8").trim();
  if (subject === "mgs-wip-snapshot") {
    const parentRes = await execGit(base, ["rev-parse", "--verify", `${commitOid}^1^{commit}`]);
    if (parentRes.code === 0) {
      const parent = parentRes.stdout.toString("utf8").trim();
      if (/^[0-9a-f]{7,64}$/i.test(parent)) return parent;
    }
  }
  const verify = await execGit(base, ["rev-parse", "--verify", `${commitOid}^{commit}`]);
  return verify.code === 0 ? verify.stdout.toString("utf8").trim() : null;
}

/**
 * Exact snapshot-to-snapshot incremental diff between two working-tree snapshot commits
 * (clean or synthetic `mgs-wip-snapshot`). Because both trees already capture tracked and
 * untracked files identically, previously-untracked files are never double-counted.
 */
export async function observeSnapshotIncrementalDiff(
  root: string,
  fromSnapshot: string,
  toSnapshot: string,
  maxDiffBytes = 256 * 1024,
): Promise<{ ok: boolean; files: string[]; diff: string; truncated: boolean }> {
  const base = canonicalRoot(root);
  if (
    !fromSnapshot ||
    !toSnapshot ||
    !/^[0-9a-f]{7,64}$/i.test(fromSnapshot) ||
    !/^[0-9a-f]{7,64}$/i.test(toSnapshot)
  ) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const [vFrom, vTo] = await Promise.all([
    execGit(base, ["rev-parse", "--verify", `${fromSnapshot}^{commit}`]),
    execGit(base, ["rev-parse", "--verify", `${toSnapshot}^{commit}`]),
  ]);
  if (vFrom.code !== 0 || vTo.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const incExcludes = [...EXCLUDE_PATHSPECS, ":(exclude)node_modules"];
  const [nameRes, diffRes] = await Promise.all([
    execGit(base, ["diff", "--name-only", "-z", fromSnapshot, toSnapshot, "--", ".", ...incExcludes]),
    execGit(base, ["diff", "--no-color", fromSnapshot, toSnapshot, "--", ".", ...incExcludes]),
  ]);
  if (diffRes.code !== 0) {
    return { ok: false, files: [], diff: "", truncated: false };
  }
  const files =
    nameRes.code === 0
      ? nameRes.stdout
          .toString("utf8")
          .split("\0")
          .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"))
          .sort()
      : [];
  const bounded = truncateUtf8(diffRes.stdout.toString("utf8"), maxDiffBytes);
  return {
    ok: true,
    files,
    diff: bounded.text,
    truncated: bounded.truncated,
  };
}

/**
 * Observes the immutable first-parent diff (`commit^1..commit`) of a specific landed commit
 * without reading the live working tree or index.
 */
export async function observeCommitChanges(
  root: string,
  commitHash: string,
  options: { maxDiffBytes?: number; includeDiff?: boolean; includeCommits?: boolean } = {},
): Promise<{ found: boolean; observation: GitObservation; diffStats: TaskDiffStats }> {
  const base = canonicalRoot(root);
  const capturedAt = Date.now();
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const includeDiff = options.includeDiff !== false;
  const includeCommits = options.includeCommits !== false;
  const zeroStats: TaskDiffStats = { additions: 0, deletions: 0, filesChanged: 0 };

  const repoCheck = await execGit(base, ["rev-parse", "--is-inside-work-tree"]);
  if (repoCheck.code !== 0) {
    return {
      found: false,
      observation: createEmptyGitObservation({
        isGitRepo: false,
        diffStatus: "unavailable",
        diffReason: "代码根目录不是 Git 仓库，无法采集 Diff",
        baselineAvailable: false,
        capturedAt,
      }),
      diffStats: zeroStats,
    };
  }

  const normalized = commitHash.trim();
  if (!normalized || !/^[0-9a-f]{7,64}$/i.test(normalized)) {
    return {
      found: false,
      observation: createEmptyGitObservation({
        diffStatus: "unavailable",
        diffReason: "无效的交付提交哈希，无法还原历史 Diff",
        baselineAvailable: false,
        capturedAt,
      }),
      diffStats: zeroStats,
    };
  }

  const verifyRes = await execGit(base, ["rev-parse", "--verify", `${normalized}^{commit}`]);
  if (verifyRes.code !== 0) {
    return {
      found: false,
      observation: createEmptyGitObservation({
        diffStatus: "unavailable",
        diffReason: `已交付提交 ${normalized.slice(0, 8)} 在当前仓库中不可用，无法还原历史 Diff`,
        baselineAvailable: false,
        capturedAt,
      }),
      diffStats: zeroStats,
    };
  }
  const resolvedHash = verifyRes.stdout.toString("utf8").trim();

  // Compare against first parent (`^1`) so merge commits show only the changes
  // introduced into the target branch, excluding unrelated upstream commits.
  const parentRes = await execGit(base, ["rev-parse", "--verify", `${resolvedHash}^1^{commit}`]);
  const parentHash = parentRes.code === 0 ? parentRes.stdout.toString("utf8").trim() : null;
  const fromTree = parentHash ?? EMPTY_TREE_HASH;

  const [nameRes, numstatRes, diffRes, logRes] = await Promise.all([
    execGit(base, ["diff", "--name-status", "-z", fromTree, resolvedHash, "--", ".", ...EXCLUDE_PATHSPECS]),
    execGit(base, ["diff", "--numstat", "-z", fromTree, resolvedHash, "--", ".", ...EXCLUDE_PATHSPECS]),
    includeDiff
      ? execGit(base, ["diff", fromTree, resolvedHash, "--", ".", ...EXCLUDE_PATHSPECS])
      : Promise.resolve(null),
    includeCommits
      ? execGit(base, ["log", "-1", "--format=%H%x00%h%x00%an%x00%ct%x00%s", resolvedHash])
      : Promise.resolve(null),
  ]);

  const numstat = numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : { totals: { additions: 0, deletions: 0 }, perFile: new Map() };
  const files = new Map<string, ChangedFile>();
  if (nameRes.code === 0) {
    for (const entry of parseNameStatusZ(nameRes.stdout)) {
      const counts = numstat.perFile.get(entry.path);
      files.set(entry.path, {
        path: entry.path,
        status: entry.status,
        staged: false,
        unstaged: false,
        ...(counts?.additions !== undefined ? { additions: counts.additions } : {}),
        ...(counts?.deletions !== undefined ? { deletions: counts.deletions } : {}),
      });
    }
  }
  const fileList = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));

  let diffReason: string | null = null;
  let rawDiff = "";
  if (includeDiff && diffRes) {
    if (diffRes.code === 0) {
      rawDiff = diffRes.stdout.toString("utf8");
    } else {
      diffReason = "历史交付提交 diff 生成失败";
    }
  }

  const boundedDiff = includeDiff ? truncateUtf8(rawDiff, maxDiffBytes) : { text: "", truncated: false };
  const omitted = includeDiff ? detectOmittedDiffContent(boundedDiff.text) : { binaryFiles: [], omittedFiles: [] };

  const commits: CommitInfo[] = [];
  if (logRes && logRes.code === 0) {
    for (const line of logRes.stdout.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const [hash = "", shortHash = "", author = "", ts = "0", ...subjectParts] = line.split("\0");
      commits.push({
        hash,
        shortHash,
        author,
        at: Number(ts) * 1000,
        subject: subjectParts.join("\0"),
      });
    }
  }

  const diffText = diffReason ? "" : boundedDiff.text;
  const diffStatus: DiffEvidenceStatus = !includeDiff ? "empty" : diffReason ? "unavailable" : diffText ? "captured" : "empty";

  return {
    found: true,
    observation: {
      isGitRepo: true,
      head: resolvedHash,
      fingerprint: null,
      dirty: false,
      files: fileList,
      filesScope: "baseline-relative",
      diff: diffText,
      diffBytes: Buffer.byteLength(diffText, "utf8"),
      diffTruncated: diffStatus === "captured" ? boundedDiff.truncated : false,
      diffStatus,
      diffReason,
      binaryFiles: diffStatus === "captured" ? omitted.binaryFiles : [],
      omittedFiles: diffStatus === "captured" ? omitted.omittedFiles : [],
      baselineRequested: parentHash,
      baselineHead: parentHash,
      baselineAvailable: true,
      commits,
      capturedAt,
    },
    diffStats: {
      additions: numstat.totals.additions,
      deletions: numstat.totals.deletions,
      filesChanged: fileList.length,
    },
  };
}

export type ReadGitCommitFileResult =
  | { kind: "ok"; bytes: Buffer }
  | { kind: "commit_missing" }
  | { kind: "not_found" }
  | { kind: "symlink" }
  | { kind: "not_file" }
  | { kind: "too_large"; size: number };

/**
 * Reads an exact blob from a specific Git commit (used by task Diff image preview when
 * the task worktree has already been cleaned up and Diff displays the delivered commit).
 * Rejects symlinks (`120000`), non-blobs, paths escaping a monorepo project subdir, and oversized objects.
 */
export async function readGitCommitFile(
  root: string,
  commitHash: string,
  relPath: string,
  maxBytes: number,
): Promise<ReadGitCommitFileResult> {
  const base = canonicalRoot(root);
  const normalized = commitHash.trim();
  if (!normalized || !/^[0-9a-f]{7,64}$/i.test(normalized)) {
    return { kind: "commit_missing" };
  }
  const verifyRes = await execGit(base, ["rev-parse", "--verify", `${normalized}^{commit}`]);
  if (verifyRes.code !== 0) {
    return { kind: "commit_missing" };
  }
  const resolvedHash = verifyRes.stdout.toString("utf8").trim();
  const gitRoot = await resolveGitToplevel(base);
  const subRel = path.relative(gitRoot, base).split(path.sep).join("/");
  const hasSubPrefix = Boolean(subRel && subRel !== "." && !subRel.startsWith(".."));
  const lookupPath = hasSubPrefix
    ? relPath.startsWith(`${subRel}/`)
      ? relPath
      : `${subRel}/${relPath}`
    : relPath;

  const treeRes = await execGit(gitRoot, ["ls-tree", "-z", "-l", resolvedHash, "--", lookupPath]);
  if (treeRes.code !== 0 || treeRes.stdout.length === 0) {
    return { kind: "not_found" };
  }

  const records = treeRes.stdout.toString("utf8").split("\0").filter(Boolean);
  let matchedMeta: string | null = null;
  for (const record of records) {
    const tabIdx = record.indexOf("\t");
    if (tabIdx < 0) continue;
    const entryPath = record.slice(tabIdx + 1);
    if (entryPath === lookupPath) {
      matchedMeta = record.slice(0, tabIdx);
      break;
    }
  }
  if (!matchedMeta) {
    return { kind: "not_found" };
  }

  const parts = matchedMeta.trim().split(/\s+/);
  const mode = parts[0] ?? "";
  const type = parts[1] ?? "";
  const objectHash = parts[2] ?? "";
  const sizeStr = parts[3] ?? "";

  if (mode === "120000") {
    return { kind: "symlink" };
  }
  if (type !== "blob" || !/^[0-9a-f]{40,64}$/i.test(objectHash)) {
    return { kind: "not_file" };
  }
  const size = Number(sizeStr);
  if (!Number.isFinite(size) || size < 0) {
    return { kind: "not_file" };
  }
  if (size > maxBytes) {
    return { kind: "too_large", size };
  }

  const blobRes = await execGit(gitRoot, ["cat-file", "blob", objectHash]);
  if (blobRes.code !== 0) {
    return { kind: "not_found" };
  }
  if (blobRes.stdout.length > maxBytes) {
    return { kind: "too_large", size: blobRes.stdout.length };
  }
  return { kind: "ok", bytes: blobRes.stdout };
}
