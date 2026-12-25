import * as fs from "node:fs";
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { canonicalRoot } from "./fs.ts";
import { isGeneralWorkspace, isGeneralWorkspaceMeta } from "./general_workspace.ts";
import {
  captureWorkingTreeTreeOid,
  computeCommitContentTreeFingerprint,
  getGitRemoteUrl,
  hasMergeCommitsBetween,
  inspectMergeTreeConflict,
  isAncestorCommit,
  isBranchContentLanded,
  listGitWorktrees,
  mergeIntoUncheckedOutBranch,
  observeGitChanges,
  observeGitDirtyStatus,
  observeGitSnapshot,
  pushBranchToRemote,
  resolveDefaultBaseBranch,
  resolveGitCommitEnvAsync,
  squashBranchCommitsToSingleCommit,
} from "./git.ts";
import { execGit, revParseCommit } from "./git/commands.ts";
import { createOrUpdateGiteePr, viewGiteePr, type GiteeApiDeps } from "./gitee.ts";
import { createOrUpdateGitHubPr, viewGitHubPr, type GitHubCommandDeps } from "./github.ts";
import { appendTaskMessage, recordTaskDelivery } from "./task_engine.ts";
import { readProjectMeta, readTaskIndex, readTaskState, updateTaskIndexDiffStats } from "./task_store.ts";
import {
  cascadeFastForwardCleanWorktrees,
  cleanupTaskWorktree,
  commitTaskWipCheckpoint,
  inspectTaskWorktree,
  isTaskOwnedEphemeralBranch,
  resolveTaskBranchMode,
} from "./task_worktree.ts";
import { detectRemoteProvider } from "./task_diff_preview.ts";
import {
  type CascadeSyncItemResult,
  type ChangedFile,
  type TaskDeliveryState,
  type TaskDiffStats,
  type TaskPrLink,
  type TaskState,
} from "./types.ts";
import { sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "./validate.ts";

// Re-export split diff/preview and checks modules so existing imports remain 100% compatible.
export {
  getTaskDiff,
  readTaskRepoFilePreview,
  resolveDeliveredCommitCandidates,
  resolveTaskRevisionSource,
  serveTaskDiffImage,
  type TaskDiffResponse,
  type TaskRepoFilePreview,
  type TaskRevisionSource,
} from "./task_diff_preview.ts";
export {
  claimVerifiedTaskChecks,
  matchesCheckPathPatterns,
  runTaskChecks,
  type ReusableCheckResult,
} from "./task_checks.ts";

export interface DeliveryVerificationSignal {
  checks?: Array<{ name: string; passed: boolean; skipped?: boolean; skipReason?: string; timedOut?: boolean; cancelled?: boolean }>;
  review?: { verdict: string; summary?: string } | null;
}

/** Deterministic PR body: model output only feeds `## 变更`; verification is composed in code. */
export function composePrBody(input: { body: string; verification?: DeliveryVerificationSignal }): string {
  const sections: string[] = [`## 变更\n${input.body.trim() || "- 见 Diff"}`];
  const lines: string[] = [];
  for (const check of input.verification?.checks ?? []) {
    const label = check.skipped
      ? `已跳过${check.skipReason ? `（${check.skipReason}）` : ""}`
      : check.cancelled
        ? "已取消"
        : check.timedOut
          ? "超时"
          : check.passed
            ? "通过"
            : "失败";
    lines.push(`- ${check.name}：${label}`);
  }
  if (input.verification?.review) {
    const { verdict, summary } = input.verification.review;
    lines.push(`- 代码审查：${verdict}${summary ? `（${summary}）` : ""}`);
  }
  if (lines.length > 0) sections.push(`## 验证\n${lines.join("\n")}`);
  return sections.join("\n\n");
}

/** Deterministic delivery text used before any model call and whenever the model path fails. */
export function buildFallbackDeliveryText(input: {
  subject: string;
  files: ChangedFile[];
  diffStats: TaskDiffStats;
  verification?: DeliveryVerificationSignal;
}): { subject: string; body: string; prBody: string } {
  const subject = input.subject.trim();
  const body = input.files
    .slice(0, 8)
    .map((file) => {
      const stats =
        typeof file.additions === "number" || typeof file.deletions === "number"
          ? `（+${file.additions ?? 0}/-${file.deletions ?? 0}）`
          : "";
      return `- \`${file.path}\`${stats}`;
    })
    .join("\n");
  return { subject, body, prBody: composePrBody({ body, verification: input.verification }) };
}

/**
 * History-safe commit preparation before delivery:
 * - Ephemeral `spawn` branches: squashes all task commits since `squashBase` into 1 clean commit.
 * - User-owned `attach` branches: never rewrites commits predating `state.worktree.baseHead` or
 *   already pushed to `origin/<branch>`, and never collapses across merge commits.
 */
async function squashWorktreeForDelivery(
  wt: string,
  taskId: string,
  state: TaskState,
  squashBase: string | null,
  commitMessage: string,
  remoteName = "origin",
): Promise<string> {
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  return withCodeRootLock(wt, "write", { kind: "delivery:squash", taskId }, async () => {
    const curHead = await revParseCommit(wt, "HEAD");
    if (!curHead) {
      throw new MangosteenError("execution_failed", "无法读取当前 Worktree HEAD");
    }
    // Pin and verify the expected task branch at the start of squash so a concurrent checkout to
    // another branch pointing at the same commit can never have that unrelated branch rewritten.
    const expectedBranch = state.worktree.branch?.trim() || null;
    const expectedHeadRef = expectedBranch ? `refs/heads/${expectedBranch}` : null;
    const initialHeadRefRes = await execGit(wt, ["symbolic-ref", "-q", "HEAD"]);
    const initialHeadRef = initialHeadRefRes.code === 0 ? initialHeadRefRes.stdout.toString("utf8").trim() : "";
    if (expectedHeadRef && initialHeadRef !== expectedHeadRef) {
      throw new MangosteenError(
        "conflict",
        `Worktree 当前检出分支与任务分支 ${expectedBranch} 不一致，已中止压缩提交以防改写无关分支`,
      );
    }
    const pinnedTargetRef = expectedHeadRef ?? (initialHeadRef || null);
    if (pinnedTargetRef) {
      const refTip = await revParseCommit(wt, pinnedTargetRef);
      if (refTip !== curHead) {
        throw new MangosteenError(
          "revision_conflict",
          `目标分支 ${expectedBranch ?? pinnedTargetRef} 引用与当前 HEAD 不一致，请重试`,
        );
      }
    }

    if (isOwned) {
      if (squashBase && squashBase !== curHead) {
        await squashBranchCommitsToSingleCommit(wt, squashBase, commitMessage);
      }
      return (await revParseCommit(wt, "HEAD")) ?? curHead;
    }

    // Attach mode: protect pre-task history & commits already published on remote.
    let floor = state.worktree.baseHead ?? squashBase;
    const branch = state.worktree.branch;
    if (branch) {
      const remoteTip = await revParseCommit(wt, `refs/remotes/${remoteName}/${branch}`);
      if (remoteTip && (await isAncestorCommit(wt, remoteTip, curHead))) {
        if (!floor || (await isAncestorCommit(wt, floor, remoteTip))) {
          floor = remoteTip;
        }
      }
    }

    if (!floor || floor === curHead || !(await isAncestorCommit(wt, floor, curHead))) {
      return curHead;
    }

    const hasMerges = await hasMergeCommitsBetween(wt, floor, curHead);
    if (!hasMerges) {
      await squashBranchCommitsToSingleCommit(wt, floor, commitMessage);
      return (await revParseCommit(wt, "HEAD")) ?? curHead;
    }

    // When merges exist inside `floor..HEAD`:
    // 1) If the entire first-parent lineage since `floor` consists ONLY of platform-created sync merges
    //    (`sync(taskId):`) and `wip(taskId):` checkpoints (zero manual user commits or manual merges),
    //    synthesize a single clean commit with `commitMessage` that preserves ALL external merged upstream
    //    parents (`-p floor -p ext1 ...`) so Git merge ancestry remains intact while eliminating raw `wip(...)` noise.
    const wipPrefix = `wip(${taskId}):`;
    const syncMergePrefix = `sync(${taskId}):`;
    const firstParentRes = await execGit(wt, [
      "log",
      "--first-parent",
      "--reverse",
      "--format=%H%x1f%P%x1f%s",
      `${floor}..${curHead}`,
    ]);
    if (firstParentRes.code === 0) {
      const chain = firstParentRes.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [hash = "", parentsRaw = "", ...subjParts] = line.split("\x1f");
          return {
            hash,
            parents: parentsRaw.split(/\s+/).filter(Boolean),
            subject: subjParts.join("\x1f").trim(),
          };
        });
      const chainStartsAtFloor = chain.length > 0 && chain[0]!.parents[0] === floor;
      const mergeCommits = chain.filter((c) => c.parents.length >= 2);
      const nonMergeCommits = chain.filter((c) => c.parents.length <= 1);
      const canSynthesizeSyncHistory =
        chainStartsAtFloor &&
        mergeCommits.length > 0 &&
        nonMergeCommits.length > 0 &&
        mergeCommits.every((c) => c.subject.startsWith(syncMergePrefix)) &&
        nonMergeCommits.every((c) => c.subject.startsWith(wipPrefix));
      if (canSynthesizeSyncHistory) {
        const rawExtParents: string[] = [];
        for (const c of chain) {
          if (c.parents.length >= 2) {
            for (const p of c.parents.slice(1)) {
              if (p && p !== floor && !rawExtParents.includes(p)) {
                rawExtParents.push(p);
              }
            }
          }
        }
        // Keep only non-redundant external parents (not already an ancestor of floor or a newer external parent).
        const keptExtParents: string[] = [];
        for (let i = 0; i < rawExtParents.length; i++) {
          const candidate = rawExtParents[i]!;
          if (await isAncestorCommit(wt, candidate, floor)) continue;
          let subsumed = false;
          for (let j = i + 1; j < rawExtParents.length; j++) {
            if (await isAncestorCommit(wt, candidate, rawExtParents[j]!)) {
              subsumed = true;
              break;
            }
          }
          if (!subsumed) keptExtParents.push(candidate);
        }
        const treeRes = await execGit(wt, ["rev-parse", `${curHead}^{tree}`]);
        const treeOid = treeRes.code === 0 ? treeRes.stdout.toString("utf8").trim() : "";
        if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
          throw new MangosteenError("execution_failed", "创建压缩交付提交失败：无法解析当前提交树");
        }
        const commitEnv = await resolveGitCommitEnvAsync(wt);
        const gpgSignRes = await execGit(wt, ["config", "--bool", "--get", "commit.gpgSign"]);
        const shouldSign = gpgSignRes.code === 0 && gpgSignRes.stdout.toString("utf8").trim().toLowerCase() === "true";
        const commitArgs = ["commit-tree", treeOid, "-p", floor];
        for (const ext of keptExtParents) {
          commitArgs.push("-p", ext);
        }
        if (shouldSign) {
          commitArgs.push("--gpg-sign");
        }
        commitArgs.push("-F", "-");
        const synthRes = await execGit(
          wt,
          commitArgs,
          30_000,
          `${commitMessage.trim()}\n`,
          commitEnv,
        );
        if (synthRes.code !== 0) {
          const detail = sanitizeOutput(
            synthRes.stderr.toString("utf8").trim() || synthRes.stdout.toString("utf8").trim(),
            400,
          ).text;
          throw new MangosteenError(
            "execution_failed",
            detail ? `创建压缩交付提交失败：${detail}` : "创建压缩交付提交失败",
          );
        }
        const synthOid = synthRes.stdout.toString("utf8").trim();
        if (!/^[0-9a-f]{40,64}$/i.test(synthOid)) {
          throw new MangosteenError("execution_failed", "创建压缩交付提交失败：返回了无效的提交哈希");
        }
        // New and old commits share the exact same tree (`${curHead}^{tree}`), so advance ONLY the
        // pinned task branch ref atomically with expected old HEAD instead of `git reset --hard` —
        // never clobbering concurrent editor saves or rewriting an unrelated branch.
        if (pinnedTargetRef) {
          const currentHeadRefRes = await execGit(wt, ["symbolic-ref", "-q", "HEAD"]);
          const currentHeadRef = currentHeadRefRes.code === 0 ? currentHeadRefRes.stdout.toString("utf8").trim() : "";
          if (currentHeadRef !== pinnedTargetRef) {
            throw new MangosteenError(
              "revision_conflict",
              `Worktree 分支在提交期间已切换（预期 ${expectedBranch ?? pinnedTargetRef}），已中止以防改写无关分支`,
            );
          }
        }
        const updateArgs = pinnedTargetRef
          ? ["update-ref", "-m", `mangosteen: deliver squash (${taskId})`, pinnedTargetRef, synthOid, curHead]
          : ["update-ref", "--no-deref", "-m", `mangosteen: deliver squash (${taskId})`, "HEAD", synthOid, curHead];
        const updateRes = await execGit(wt, updateArgs, 15_000, undefined, commitEnv);
        if (updateRes.code !== 0) {
          const detail = sanitizeOutput(
            updateRes.stderr.toString("utf8").trim() || updateRes.stdout.toString("utf8").trim(),
            400,
          ).text;
          throw new MangosteenError(
            "revision_conflict",
            detail
              ? `分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动：${detail}`
              : "分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动",
          );
        }
        return synthOid;
      }
    }

    // 2) Otherwise (manual non-WIP commits exist before the latest merge), only squash trailing
    //    contiguous `wip(taskId):` checkpoints after the latest merge commit, preserving manual history.
    const latestMergeRes = await execGit(wt, ["rev-list", "--merges", "-n", "1", `${floor}..${curHead}`]);
    const latestMerge = latestMergeRes.code === 0 ? latestMergeRes.stdout.toString("utf8").trim() : "";
    if (!latestMerge || latestMerge === curHead) {
      return curHead;
    }
    const afterMergeRes = await execGit(wt, ["log", "--format=%s", `${latestMerge}..${curHead}`]);
    if (afterMergeRes.code === 0) {
      const subjects = afterMergeRes.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (subjects.length > 0 && subjects.every((s) => s.startsWith(wipPrefix))) {
        await squashBranchCommitsToSingleCommit(wt, latestMerge, commitMessage);
      }
    }
    return (await revParseCommit(wt, "HEAD")) ?? curHead;
  });
}

/**
 * Transparent local merge delivery (zero hard verification/acceptance gates) with 3-state
 * topology-aware merge:
 * - State A (targetBranch unchecked out): atomic object-layer merge (`update-ref` / `merge-tree`
 *   + `commit-tree`), never switches or blocks on an unrelated dirty main checkout.
 * - State B (targetBranch checked out in main): merges cleanly in main after dirty check.
 * - State C (targetBranch checked out in another worktree): merges in that worktree if idle & clean.
 */
export async function mergeTaskToMain(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    targetBranch?: string;
    deleteSourceBranch?: boolean;
    push?: boolean;
    remote?: string;
    activeTaskIds?: ReadonlySet<string>;
  } = {},
): Promise<{
  delivery: TaskDeliveryState;
  cascadeResults: CascadeSyncItemResult[];
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持合入分支操作");
  }
  const remoteName =
    opts.push || opts.remote !== undefined
      ? validateGitRemoteName(opts.remote?.trim() || "origin")
      : "origin";
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有可合入的独立 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();

  const mainSnap = await observeGitSnapshot(base);
  if (!mainSnap) {
    throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
  }

  let wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
  if (isOwned && wtInspection.aheadCommits === 0 && !wtInspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱相对目标分支没有代码改动可合入");
  }

  let targetBranch = "";
  let landedHash = "";
  // Serialize conflict pre-check (against ephemeral snapshot BEFORE mutating branch HEAD),
  // final commit/squash, and target merge under the main repo write lock.
  await withCodeRootLock(base, "write", { kind: "delivery:merge", taskId }, async () => {
    const lockedMainSnap = await observeGitSnapshot(base);
    if (!lockedMainSnap) {
      throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
    }

    const rawTarget =
      opts.targetBranch?.trim() ||
      state.worktree.baseBranch?.trim() ||
      (await resolveDefaultBaseBranch(base)) ||
      (await execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.toString("utf8").trim();
    targetBranch = validateGitBranchName(rawTarget);

    if (targetBranch === branch) {
      throw new MangosteenError("invalid_input", `目标分支与当前任务分支相同（${branch}），请使用「整理提交 / 推送」或选择其他目标分支`);
    }

    wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
    const targetLocalTip = await revParseCommit(base, `refs/heads/${targetBranch}`);
    const targetRemoteTip = targetLocalTip ? null : await revParseCommit(base, `refs/remotes/${remoteName}/${targetBranch}`);
    const targetRefForDiff = targetLocalTip
      ? `refs/heads/${targetBranch}`
      : targetRemoteTip
        ? `refs/remotes/${remoteName}/${targetBranch}`
        : null;
    if (!targetRefForDiff) {
      throw new MangosteenError("not_found", `未找到目标分支 ${targetBranch}`);
    }

    // Build an ephemeral read-only snapshot of the worktree (including uncommitted edits)
    // so conflict pre-flight runs WITHOUT mutating the branch HEAD on failure.
    const preflightRightRef = wtInspection.dirty
      ? await captureWorkingTreeTreeOid(wt, "HEAD", { strict: true })
      : ((await revParseCommit(wt, "HEAD")) ?? branch);
    if (!wtInspection.dirty && preflightRightRef && (await isAncestorCommit(base, preflightRightRef, targetRefForDiff))) {
      throw new MangosteenError("invalid_input", `当前分支相对 ${targetBranch} 没有新的代码改动可合入`);
    }

    // Locate where `targetBranch` is currently checked out (State A / B / C); fail closed if topology cannot be read.
    const worktrees = await listGitWorktrees(base, { strict: true });
    const targetWt = worktrees.find((w) => !(w.prunable && w.missing) && w.branch === targetBranch) ?? null;

    if (targetWt?.isMain && lockedMainSnap.dirty) {
      throw new MangosteenError(
        "conflict",
        `主仓库当前正检出 ${targetBranch} 且存在未提交改动，请先清理或暂存主仓库后再合入`,
      );
    }

    if (targetWt && !targetWt.isMain) {
      const idx = readTaskIndex(base);
      const occupantTask = idx.tasks.find((t) => t.worktreePath && canonicalRoot(t.worktreePath) === targetWt.path);
      if (occupantTask && opts.activeTaskIds?.has(occupantTask.id)) {
        throw new MangosteenError(
          "conflict",
          `目标分支 ${targetBranch} 正在被运行中的任务「${occupantTask.title}」使用，请等待其完成后再合入`,
        );
      }
      const otherDirty = await observeGitDirtyStatus(targetWt.path).catch(() => null);
      if (otherDirty?.dirty) {
        throw new MangosteenError(
          "conflict",
          `目标分支 ${targetBranch} 所在工作区（${occupantTask ? `任务「${occupantTask.title}」` : targetWt.path}）存在未提交改动，请先清理后再合入`,
        );
      }
    }

    const preConflict = await inspectMergeTreeConflict(base, {
      leftRef: targetRefForDiff,
      rightRef: preflightRightRef,
    });
    if (!preConflict.unavailable && !preConflict.clean) {
      const fileHint =
        preConflict.conflictFiles.length > 0
          ? `（冲突文件：${preConflict.conflictFiles.slice(0, 6).join(", ")}${
              preConflict.conflictFiles.length > 6 ? ` 等共 ${preConflict.conflictFiles.length} 个` : ""
            }）`
          : "";
      throw new MangosteenError(
        "conflict",
        `合入 ${targetBranch} 存在冲突${fileHint}，未改写当前任务分支。建议先同步 ${targetBranch} 并在对话中让 Agent 解决冲突。`,
      );
    }

    // Only commit unstaged edits AFTER all pre-flight checks pass; fail loudly on git commit errors (e.g. GPG signing).
    if (wtInspection.dirty) {
      await commitTaskWipCheckpoint(base, taskId, "final", { throwOnError: true });
      const postWipDirty = await observeGitDirtyStatus(wt);
      if (postWipDirty?.dirty) {
        throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，已中止合入以防止数据丢失");
      }
      wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
    }

    const taskHeadBeforeSquash = await revParseCommit(wt, "HEAD");
    if (taskHeadBeforeSquash && (await isAncestorCommit(base, taskHeadBeforeSquash, targetRefForDiff))) {
      throw new MangosteenError("invalid_input", `当前分支相对 ${targetBranch} 没有新的代码改动可合入`);
    }

    const taskHeadOid = await squashWorktreeForDelivery(
      wt,
      taskId,
      state,
      wtInspection.baseHead,
      commitMessage,
      remoteName,
    );

    const mergeIntoCheckedOutDir = async (dir: string, isMainTarget: boolean): Promise<string> => {
      const env = await resolveGitCommitEnvAsync(dir);
      let res: Awaited<ReturnType<typeof execGit>>;
      try {
        res = await execGit(dir, ["merge", "--ff-only", branch], 60_000, undefined, env);
        if (res.code !== 0) {
          res = await execGit(dir, ["merge", "--no-ff", "-m", commitMessage, branch], 60_000, undefined, env);
        }
      } catch (err) {
        await execGit(dir, ["merge", "--abort"]).catch(() => null);
        const detail = err instanceof Error ? err.message : String(err);
        throw new MangosteenError(
          "execution_failed",
          `合入 ${targetBranch} 执行异常或超时，已尝试中止合并：${sanitizeOutput(detail, 500).text}`,
        );
      }
      if (res.code !== 0) {
        await execGit(dir, ["merge", "--abort"]).catch(() => null);
        const detail =
          res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim() || `git merge exited ${res.code}`;
        const hint = isMainTarget
          ? `建议先同步 ${targetBranch} 并在对话中让 Agent 解决冲突`
          : `建议先同步 ${targetBranch} 后重试`;
        throw new MangosteenError(
          "conflict",
          `合入 ${targetBranch} 遇到冲突，已自动中止合并。${hint}：${sanitizeOutput(detail, 500).text}`,
        );
      }
      const landedCommit = await revParseCommit(dir, "HEAD");
      if (!landedCommit || !(await isAncestorCommit(dir, taskHeadOid, landedCommit))) {
        throw new MangosteenError(
          "execution_failed",
          `合入 ${targetBranch} 后未能验证提交 ${taskHeadOid.slice(0, 8)} 已落地（HEAD=${landedCommit?.slice(0, 8) ?? "unknown"}），已中止清理以防改动丢失`,
        );
      }
      return landedCommit;
    };

    if (!targetWt) {
      // State A: targetBranch is not checked out anywhere — atomic object-layer merge.
      const merged = await mergeIntoUncheckedOutBranch(base, {
        targetBranch,
        taskHeadOid,
        commitMessage,
        remote: remoteName,
        fallbackWorktreePath: wt,
        taskId,
      });
      landedHash = merged.landedHash;
    } else if (targetWt.isMain) {
      // State B: targetBranch is checked out in main workspace.
      landedHash = await mergeIntoCheckedOutDir(base, true);
    } else {
      // State C: targetBranch is checked out in another clean, idle worktree.
      await withCodeRootLock(targetWt.path, "write", { kind: "delivery:merge-target-wt", taskId }, async () => {
        landedHash = await mergeIntoCheckedOutDir(targetWt.path, false);
      });
    }
  });

  const landedCodeTreeHash = await computeCommitContentTreeFingerprint(base, landedHash);
  let delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "local_merge",
    commitHash: landedHash,
    shortHash: landedHash.slice(0, 8),
    commitMessage,
    targetBranch,
    filesCount: wtInspection.diffStats.filesChanged,
    codeTreeHash: landedCodeTreeHash,
  };

  // Cleanup: spawn branches are removed automatically; attached user branches are preserved unless explicitly requested.
  const shouldDeleteSourceBranch = isOwned || opts.deleteSourceBranch === true;
  await cleanupTaskWorktree(base, taskId, {
    force: true,
    deleteBranch: shouldDeleteSourceBranch,
    allowDeleteUnownedBranch: opts.deleteSourceBranch === true,
  });
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: true,
    clearWorktree: true,
    preserveBranch: !shouldDeleteSourceBranch,
  });

  if (opts.push && targetBranch) {
    try {
      const remoteUrl = await getGitRemoteUrl(base, remoteName);
      if (!remoteUrl) {
        throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
      }
      await withCodeRootLock(base, "read", { kind: "delivery:push", taskId }, async () => {
        await pushBranchToRemote(base, targetBranch, remoteName, { forceWithLease: false });
      });
      delivery = {
        ...delivery,
        pushedToRemote: true,
        pushRemote: remoteName,
        pushedAt: Date.now(),
        pushError: null,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      delivery = {
        ...delivery,
        pushedToRemote: false,
        pushRemote: remoteName,
        pushError: sanitizeOutput(reason, 600).text,
      };
    }
    await recordTaskDelivery(base, taskId, delivery, {
      closeTask: true,
      clearWorktree: true,
      preserveBranch: !shouldDeleteSourceBranch,
    });
  }

  const cascadeResults = await cascadeFastForwardCleanWorktrees(base, {
    excludeTaskId: taskId,
    targetBranch,
    targetRef: `refs/heads/${targetBranch}`,
    targetHead: landedHash,
    activeTaskIds: opts.activeTaskIds,
  });
  return { delivery, cascadeResults };
}

/**
 * Direct commit & optional non-force push delivery for tasks attached to an existing branch:
 * squashes only this task's unpushed WIP commits on top of the existing branch history,
 * optionally pushes to origin, and releases the physical worktree while keeping the branch ref intact.
 */
export async function commitTaskAttachedBranch(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    push?: boolean;
    remote?: string;
    releaseLocalWorktree?: boolean;
  } = {},
): Promise<{ delivery: TaskDeliveryState }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持分支提交操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有活跃的 Worktree 沙箱");
  }
  const remoteName =
    opts.push || opts.remote !== undefined
      ? validateGitRemoteName(opts.remote?.trim() || "origin")
      : "origin";
  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();

  // Fail loudly if git commit fails (e.g. GPG signing failure) so worktree is NEVER cleaned with dirty edits.
  await commitTaskWipCheckpoint(base, taskId, "final", { throwOnError: true });
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (inspection.dirty) {
    throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失");
  }
  if (inspection.aheadCommits === 0) {
    throw new MangosteenError("invalid_input", "当前分支工作区没有新的改动可整理提交");
  }

  const headHash = await squashWorktreeForDelivery(
    wt,
    taskId,
    state,
    inspection.baseHead,
    commitMessage,
    remoteName,
  );

  // Verify the branch ref actually contains the new commit and the worktree has zero pending edits
  // before recording delivery or releasing the worktree directory.
  const [postDirty, branchRefTip] = await Promise.all([
    observeGitDirtyStatus(wt),
    revParseCommit(base, `refs/heads/${branch}`),
  ]);
  if (postDirty?.dirty) {
    throw new MangosteenError("execution_failed", "整理提交后工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失");
  }
  if (!branchRefTip || branchRefTip !== headHash) {
    throw new MangosteenError("execution_failed", `目标分支 ${branch} 未包含已整理提交，已中止释放 Worktree`);
  }
  if (state.worktree.baseHead && headHash === state.worktree.baseHead) {
    throw new MangosteenError("execution_failed", "未能生成新的交付提交，已保留 Worktree 以防止改动丢失");
  }

  const committedCodeTreeHash = (await computeCommitContentTreeFingerprint(base, headHash)) ?? inspection.codeTreeHash;
  let delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "branch_commit",
    commitHash: headHash,
    shortHash: headHash.slice(0, 8),
    commitMessage,
    targetBranch: branch,
    filesCount: inspection.diffStats.filesChanged,
    codeTreeHash: committedCodeTreeHash,
  };

  if (opts.push) {
    try {
      const remoteUrl = await getGitRemoteUrl(base, remoteName);
      if (!remoteUrl) {
        throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
      }
      await withCodeRootLock(wt, "read", { kind: "delivery:push-branch", taskId }, async () => {
        await pushBranchToRemote(wt, branch, remoteName, { forceWithLease: false });
      });
      delivery = {
        ...delivery,
        pushedToRemote: true,
        pushRemote: remoteName,
        pushedAt: Date.now(),
        pushError: null,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      delivery = {
        ...delivery,
        pushedToRemote: false,
        pushRemote: remoteName,
        pushError: sanitizeOutput(reason, 600).text,
      };
    }
  }

  const release = opts.releaseLocalWorktree !== false;
  if (release) {
    await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: false });
  }
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: release,
    clearWorktree: release,
    preserveBranch: true,
    // Advance baseHead when retaining the worktree so staged milestone commits are never
    // squashed away by subsequent delivery rounds on the same attached branch.
    ...(!release
      ? {
          advanceBaseHead: headHash,
          diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
        }
      : {}),
  });
  return { delivery };
}

/**
 * Pushes an already locally-merged or branch-committed task's target branch to the configured
 * Git remote (strictly non-force). Persists push success or failure on `task.delivery`.
 */
export async function pushTaskDeliveryToRemote(
  projectRoot: string,
  taskId: string,
  opts: { remote?: string; expectedCommitHash?: string } = {},
): Promise<{ delivery: TaskDeliveryState }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持推送操作");
  }
  const state = readTaskState(base, taskId);
  const existing = state.delivery;
  if (!existing || (existing.mode !== "local_merge" && existing.mode !== "branch_commit") || !existing.targetBranch) {
    throw new MangosteenError("invalid_input", "仅已本地合入或已提交分支的任务支持推送到远端");
  }
  const expectedCommitHash = opts.expectedCommitHash?.trim();
  if (expectedCommitHash && existing.commitHash && existing.commitHash !== expectedCommitHash) {
    throw new MangosteenError("revision_conflict", "该推送操作对应的交付提交已过期，请重新打开交付状态后再操作");
  }
  const remoteName = validateGitRemoteName(opts.remote?.trim() || existing.pushRemote || "origin");
  const remoteUrl = await getGitRemoteUrl(base, remoteName);
  if (!remoteUrl) {
    throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
  }
  const targetBranch = existing.targetBranch;
  // Validate that the confirmed delivery commit is still the exact branch tip for branch_commit
  // (or still present in targetBranch history for local_merge) BEFORE touching the remote or overwriting pushError.
  await withCodeRootLock(base, "read", { kind: "delivery:push-preflight", taskId }, async () => {
    const branchTip = await revParseCommit(base, `refs/heads/${targetBranch}`);
    if (!branchTip) {
      throw new MangosteenError("not_found", `本地分支 ${targetBranch} 不存在，无法推送`);
    }
    if (existing.mode === "branch_commit" && existing.commitHash) {
      if (branchTip !== existing.commitHash) {
        throw new MangosteenError(
          "revision_conflict",
          `分支 ${targetBranch} 已包含后续新提交（当前交付为 ${existing.shortHash ?? existing.commitHash.slice(0, 8)}），已拒绝直接推送以防发布未整理 WIP；请先重新交付提交后再推送`,
        );
      }
    } else if (existing.mode === "local_merge" && existing.commitHash) {
      if (!(await isAncestorCommit(base, existing.commitHash, branchTip))) {
        throw new MangosteenError(
          "revision_conflict",
          `目标分支 ${targetBranch} 已不再包含原交付提交 ${existing.shortHash ?? existing.commitHash.slice(0, 8)}，已中止推送`,
        );
      }
    }
  });
  try {
    await withCodeRootLock(base, "read", { kind: "delivery:push", taskId }, async () => {
      await pushBranchToRemote(base, targetBranch, remoteName, {
        forceWithLease: false,
        // Pin branch_commit push to the exact confirmed commit OID so concurrent commits cannot be published.
        ...(existing.mode === "branch_commit" && existing.commitHash ? { commitHash: existing.commitHash } : {}),
      });
    });
    const updated: TaskDeliveryState = {
      ...existing,
      pushedToRemote: true,
      pushRemote: remoteName,
      pushedAt: Date.now(),
      pushError: null,
    };
    await recordTaskDelivery(base, taskId, updated, { closeTask: state.status === "closed", clearWorktree: false });
    return { delivery: updated };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const failed: TaskDeliveryState = {
      ...existing,
      pushedToRemote: false,
      pushRemote: remoteName,
      pushError: sanitizeOutput(reason, 600).text,
    };
    await recordTaskDelivery(base, taskId, failed, { closeTask: state.status === "closed", clearWorktree: false }).catch(() => {});
    if (err instanceof MangosteenError) throw err;
    throw new MangosteenError("execution_failed", `推送 ${targetBranch} 到 ${remoteName} 失败: ${sanitizeOutput(reason, 600).text}`);
  }
}

/**
 * Squashes worktree commits, pushes branch, and opens a GitHub or Gitee PR.
 * Optionally releases the local worktree immediately if the user prefers.
 */
export async function createTaskPr(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    prTitle?: string;
    prBody?: string;
    baseBranch?: string;
    releaseLocalWorktree?: boolean;
    githubDeps?: GitHubCommandDeps;
    giteeDeps?: GiteeApiDeps;
  } = {},
): Promise<{ delivery: TaskDeliveryState; pr: TaskPrLink }> {
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  if (isGeneralWorkspaceMeta(projectMeta)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持创建 PR 操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有活跃的 Worktree 沙箱");
  }
  const remote = await detectRemoteProvider(base, projectMeta);
  if (!remote.provider || !remote.repo) {
    throw new MangosteenError("invalid_input", "未检测到有效的 GitHub 或 Gitee 远程仓库配置");
  }

  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();
  const prTitle = (opts.prTitle?.trim() || commitMessage).trim();
  const explicitPrBody = opts.prBody !== undefined && opts.prBody.trim() ? opts.prBody.trim() : undefined;
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  const baseBranch =
    opts.baseBranch?.trim() ||
    state.worktree.baseBranch ||
    projectMeta.github?.defaultBaseBranch ||
    projectMeta.gitee?.defaultBaseBranch ||
    (await resolveDefaultBaseBranch(base)) ||
    "main";

  await commitTaskWipCheckpoint(base, taskId, "pr", { throwOnError: true });
  const prePrDirty = await observeGitDirtyStatus(wt);
  if (prePrDirty?.dirty) {
    throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，无法创建/更新 PR");
  }
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (isOwned && inspection.aheadCommits === 0 && !inspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱没有可推送的代码改动");
  }

  const squashBase = inspection.baseHead;
  const headHash = await squashWorktreeForDelivery(wt, taskId, state, squashBase, commitMessage, "origin");

  let defaultCreateBody = `Created by Mangosteen for ${taskId}.`;
  if (!explicitPrBody) {
    const obs = await observeGitChanges(wt, {
      sinceHead: squashBase,
      includeDiff: false,
      includeCommits: false,
    }).catch(() => null);
    if (obs) {
      const fallback = buildFallbackDeliveryText({
        subject: prTitle,
        files: obs.files,
        diffStats: inspection.diffStats,
      });
      if (fallback.prBody.trim()) defaultCreateBody = fallback.prBody.trim();
    }
  }

  await pushBranchToRemote(wt, branch, "origin", { forceWithLease: isOwned });

  let pr: TaskPrLink;
  if (remote.provider === "github") {
    const created = await createOrUpdateGitHubPr(
      {
        root: wt,
        repo: remote.repo,
        headBranch: branch,
        baseBranch,
        title: prTitle,
        ...(explicitPrBody !== undefined ? { body: explicitPrBody } : {}),
        defaultCreateBody,
      },
      opts.githubDeps,
    );
    pr = {
      provider: "github",
      repo: remote.repo,
      number: created.number,
      url: created.url,
      title: created.title || prTitle,
      headBranch: branch,
      baseBranch,
      state: "open",
      lastSyncedAt: Date.now(),
    };
  } else {
    const created = await createOrUpdateGiteePr(
      {
        repo: remote.repo,
        enterprise: projectMeta.gitee?.enterprise ?? null,
        headBranch: branch,
        baseBranch,
        title: prTitle,
        ...(explicitPrBody !== undefined ? { body: explicitPrBody } : {}),
        defaultCreateBody,
      },
      opts.giteeDeps,
    );
    pr = {
      provider: "gitee",
      repo: remote.repo,
      number: created.number,
      providerId: created.providerId ?? null,
      url: created.url,
      title: created.title || prTitle,
      headBranch: branch,
      baseBranch,
      state: "open",
      lastSyncedAt: Date.now(),
    };
  }

  const delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "pr",
    commitHash: headHash,
    shortHash: headHash.slice(0, 8),
    commitMessage,
    targetBranch: baseBranch,
    filesCount: inspection.diffStats.filesChanged,
    codeTreeHash: inspection.codeTreeHash,
    pr,
  };

  if (opts.releaseLocalWorktree) {
    await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: false });
  }
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: false,
    clearWorktree: Boolean(opts.releaseLocalWorktree),
    clearAttention: true,
  });
  await updateTaskIndexDiffStats(
    base,
    taskId,
    opts.releaseLocalWorktree ? { additions: 0, deletions: 0, filesChanged: 0 } : inspection.diffStats,
    { currentCodeTreeHash: inspection.codeTreeHash },
  ).catch(() => {});

  return { delivery, pr };
}

export type PrWorktreeRetainReason = "task_busy" | "worktree_locked" | "git_unreadable" | "dirty_or_diverged";

/**
 * Syncs PR state from GitHub/Gitee; if merged, safely cleans up the local
 * worktree & branch and closes the task only when local edits cannot be lost.
 * Both manual and background sync share the same fail-closed protection by default.
 */
function isLegacyPrCiAttentionReason(reason: string | null | undefined, prNumber?: number): boolean {
  if (!reason) return false;
  if (typeof prNumber === "number") {
    return reason.startsWith(`PR #${prNumber} 远端 CI 失败`);
  }
  return /^PR #\d+ 远端 CI 失败/.test(reason);
}

function prMeaningfullyChanged(prev: TaskPrLink, next: TaskPrLink): boolean {
  const prevFailed = prev.ciFailedNames ?? [];
  const nextFailed = next.ciFailedNames ?? [];
  const failedSame =
    prevFailed.length === nextFailed.length && prevFailed.every((name, idx) => name === nextFailed[idx]);
  return (
    prev.state !== next.state ||
    (prev.mergedAt ?? null) !== (next.mergedAt ?? null) ||
    (prev.mergeCommit ?? null) !== (next.mergeCommit ?? null) ||
    (prev.headRefOid ?? null) !== (next.headRefOid ?? null) ||
    (prev.ciStatus ?? null) !== (next.ciStatus ?? null) ||
    !failedSame
  );
}

export async function syncTaskPrStatus(
  projectRoot: string,
  taskId: string,
  opts: {
    githubDeps?: GitHubCommandDeps;
    giteeDeps?: GiteeApiDeps;
    /**
     * Kept for backward compatibility. Fail-closed safe cleanup is now always the default
     * unless `forceDiscardWorktree: true` is explicitly passed.
     */
    safeAutoCleanup?: boolean;
    /** Explicitly discard dirty or diverged local worktree edits on merged PR sync. Defaults to false. */
    forceDiscardWorktree?: boolean;
    /** True when the task currently has an active run/pipeline; blocks destructive cleanup. */
    isTaskBusy?: boolean;
  } = {},
): Promise<{
  pr: TaskPrLink;
  merged: boolean;
  cleanedWorktree: boolean;
  prChanged: boolean;
  attentionCleared?: boolean;
  retainedWorktree?: boolean;
  retainReason?: PrWorktreeRetainReason;
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持同步 PR 状态");
  }
  const state = readTaskState(base, taskId);
  const existingPr = state.delivery?.pr;
  if (!existingPr) {
    throw new MangosteenError("not_found", "当前任务尚未关联 PR");
  }

  let updatedPr: TaskPrLink;
  if (existingPr.provider === "github") {
    const view = await viewGitHubPr({ root: base, repo: existingPr.repo, prNumber: existingPr.number }, opts.githubDeps);
    updatedPr = {
      ...existingPr,
      state: view.state,
      mergedAt: view.mergedAt ?? null,
      mergeCommit: view.mergeCommit ?? null,
      ...(view.headRefOid ? { headRefOid: view.headRefOid } : {}),
      ...(view.ciStatus !== undefined ? { ciStatus: view.ciStatus } : {}),
      ...(view.ciFailedNames ? { ciFailedNames: view.ciFailedNames } : { ciFailedNames: undefined }),
      lastSyncedAt: Date.now(),
    };
  } else {
    const view = await viewGiteePr(
      {
        repo: existingPr.repo,
        enterprise: readProjectMeta(base).gitee?.enterprise ?? null,
        prNumber: existingPr.number,
        providerId: existingPr.providerId ?? null,
      },
      opts.giteeDeps,
    );
    updatedPr = {
      ...existingPr,
      state: view.state,
      mergedAt: view.mergedAt ?? null,
      mergeCommit: view.mergeCommit ?? null,
      lastSyncedAt: Date.now(),
    };
  }

  const merged = updatedPr.state === "merged";
  let cleanedWorktree = false;
  let retainedWorktree = false;
  let retainReason: PrWorktreeRetainReason | undefined;

  if (merged) {
    const latestState = readTaskState(base, taskId);
    const hasWorktree = Boolean(latestState.worktree.path || latestState.worktree.branch);
    const forceDiscard = opts.forceDiscardWorktree === true;

    if (hasWorktree && forceDiscard) {
      if (opts.isTaskBusy) {
        throw new MangosteenError("revision_conflict", "当前任务正在运行，无法强制清理 Worktree");
      }
      const cleanup = await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: true });
      cleanedWorktree = cleanup.cleaned;
    } else if (hasWorktree) {
      const deliveredSha = latestState.delivery?.commitHash ?? updatedPr.headRefOid ?? null;

      const evaluateAndCleanSafely = async (
        parentLeaseId?: string,
      ): Promise<{
        cleaned: boolean;
        retainReason?: PrWorktreeRetainReason;
      }> => {
        if (opts.isTaskBusy) {
          return { cleaned: false, retainReason: "task_busy" };
        }
        let insp: Awaited<ReturnType<typeof inspectTaskWorktree>>;
        try {
          insp = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
        } catch {
          return { cleaned: false, retainReason: "git_unreadable" };
        }

        if (insp.exists) {
          // Fail-closed: if Git state or HEAD cannot be read reliably, keep the worktree.
          if (!insp.isGitRepo || !insp.head || !insp.codeTreeHash) {
            return { cleaned: false, retainReason: "git_unreadable" };
          }
          if (insp.dirty) {
            return { cleaned: false, retainReason: "dirty_or_diverged" };
          }
          if (deliveredSha) {
            if (insp.head !== deliveredSha) {
              return { cleaned: false, retainReason: "dirty_or_diverged" };
            }
          } else if (insp.hasUnsavedWork) {
            const landed =
              latestState.worktree.branch && latestState.worktree.baseBranch
                ? await isBranchContentLanded(base, latestState.worktree.baseBranch, latestState.worktree.branch).catch(
                    () => false,
                  )
                : false;
            if (!landed) {
              return { cleaned: false, retainReason: "dirty_or_diverged" };
            }
          }
        } else if (latestState.worktree.branch) {
          const tipRes = await execGit(base, [
            "rev-parse",
            "--verify",
            `refs/heads/${latestState.worktree.branch}`,
          ]).catch(() => null);
          let branchTip: string | null = tipRes && tipRes.code === 0 ? tipRes.stdout.toString("utf8").trim() : null;
          let refMissing = false;
          if (!branchTip) {
            const gitDirRes = await execGit(base, ["rev-parse", "--git-dir"]).catch(() => null);
            if (!gitDirRes || gitDirRes.code !== 0) {
              return { cleaned: false, retainReason: "git_unreadable" };
            }
            refMissing = true;
          }
          if (!refMissing) {
            if (!branchTip) {
              return { cleaned: false, retainReason: "git_unreadable" };
            }
            if (deliveredSha) {
              if (branchTip !== deliveredSha) {
                return { cleaned: false, retainReason: "dirty_or_diverged" };
              }
            } else {
              const landed = latestState.worktree.baseBranch
                ? await isBranchContentLanded(base, latestState.worktree.baseBranch, latestState.worktree.branch).catch(
                    () => false,
                  )
                : false;
              if (!landed) {
                return { cleaned: false, retainReason: "dirty_or_diverged" };
              }
            }
          }
        }

        const cleanup = await cleanupTaskWorktree(base, taskId, {
          force: true,
          deleteBranch: true,
          ...(parentLeaseId ? { parentLeaseId } : {}),
        });
        return { cleaned: cleanup.cleaned };
      };

      const wtPath = latestState.worktree.path;
      let outcome: { cleaned: boolean; retainReason?: PrWorktreeRetainReason };
      if (wtPath && fs.existsSync(wtPath)) {
        try {
          outcome = await withCodeRootLock(
            wtPath,
            "write",
            { kind: "delivery:sync-pr-cleanup", taskId },
            (lease) => evaluateAndCleanSafely(lease.id),
          );
        } catch (err) {
          if (err instanceof MangosteenError && err.code === "revision_conflict") {
            outcome = { cleaned: false, retainReason: "worktree_locked" };
          } else {
            throw err;
          }
        }
      } else {
        outcome = await evaluateAndCleanSafely();
      }

      cleanedWorktree = outcome.cleaned;
      if (outcome.retainReason) {
        retainedWorktree = true;
        retainReason = outcome.retainReason;
        const retainMessage =
          retainReason === "task_busy" || retainReason === "worktree_locked"
            ? `远端 PR #${updatedPr.number} 已合并，但当前任务或 Worktree 正在执行中，已为你保留工作区供确认。`
            : retainReason === "git_unreadable"
              ? `远端 PR #${updatedPr.number} 已合并，但未能安全读取本地 Worktree Git 状态，已为你保留工作区供确认。`
              : `远端 PR #${updatedPr.number} 已合并，但本地 Worktree 存在未提交改动或新提交，已为你保留工作区供确认。`;
        await appendTaskMessage(base, taskId, {
          role: "system",
          text: retainMessage,
          preserveUpdatedAt: true,
        });
      }
    }
  }

  const prChanged = prMeaningfullyChanged(existingPr, updatedPr);
  let attentionCleared = false;

  await recordTaskDelivery(
    base,
    taskId,
    {
      ...state.delivery!,
      pr: updatedPr,
    },
    {
      closeTask: merged && !retainedWorktree,
      clearWorktree: merged && cleanedWorktree,
      clearAttention: (currentReason) => {
        if (isLegacyPrCiAttentionReason(currentReason, updatedPr.number)) {
          attentionCleared = true;
          return true;
        }
        return false;
      },
      preserveUpdatedAt: true,
    },
  );

  return {
    pr: updatedPr,
    merged,
    cleanedWorktree,
    prChanged,
    ...(attentionCleared ? { attentionCleared: true } : {}),
    ...(retainedWorktree ? { retainedWorktree: true, retainReason } : {}),
  };
}
