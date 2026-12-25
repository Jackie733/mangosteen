import { MangosteenError } from "../errors.ts";
import { LONE_SURROGATE } from "./primitives.ts";

export const GIT_REF_RE = /^[0-9a-f]{7,64}$/i;

export const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export const GITEE_ENTERPRISE_RE = /^[A-Za-z0-9_.-]{1,100}$/;

export const GITEE_ISSUE_IDENT_RE = /^[A-Za-z0-9]{4,16}$/;

/** Characters forbidden anywhere in a Git ref per `git-check-ref-format(1)` (ASCII controls, space, DEL, ~^:?*[\). */
const GIT_REF_FORBIDDEN_CHAR_RE = /[\x00-\x20\x7f~^:?*[\]\\]/;
export const MAX_GIT_BRANCH_BYTES = 1024;
/** Accommodates any valid branch name plus `refs/remotes/<remote>/` prefix (up to 78 bytes). */
export const MAX_GIT_REF_BYTES = 1280;

export const GIT_REMOTE_RE = /^(?![-.])(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._-]{1,64}(?<!\.lock)(?<!\.)$/;

/**
 * Validates a Git ref or branch-like identifier strictly according to `git-check-ref-format(1)`
 * without artificially restricting names to ASCII (so Unicode / Chinese branch names work natively).
 * Also rejects leading `-` so refs can never be parsed as CLI flags by `git` subcommands.
 */
export function isValidGitRefName(ref: string): boolean {
  if (typeof ref !== "string" || ref.length === 0) return false;
  if (Buffer.byteLength(ref, "utf8") > MAX_GIT_REF_BYTES) return false;
  if (LONE_SURROGATE.test(ref)) return false;
  if (ref === "@") return false;
  if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{")) return false;
  if (GIT_REF_FORBIDDEN_CHAR_RE.test(ref)) return false;
  for (const component of ref.split("/")) {
    if (component.length === 0 || component.startsWith(".") || component.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

/** Validates a Git branch name according to `git check-ref-format --branch` (native Unicode supported). */
export function isValidGitBranchName(branch: string): boolean {
  if (typeof branch !== "string") return false;
  if (branch === "HEAD") return false;
  if (Buffer.byteLength(branch, "utf8") > MAX_GIT_BRANCH_BYTES) return false;
  return isValidGitRefName(branch);
}

export function validateGitHubRepoSlug(repo: string): string {
  const trimmed = repo.trim();
  if (!GITHUB_REPO_RE.test(trimmed)) {
    throw new MangosteenError("invalid_input", `无效的 GitHub 仓库标识（应为 owner/repo）: ${repo}`, {
      messageKey: "github.errInvalidRepo",
      messageParams: { repo },
    });
  }
  return trimmed;
}

export function validateGiteeRepoSlug(repo: string): string {
  const trimmed = repo.trim();
  if (!GITHUB_REPO_RE.test(trimmed)) {
    throw new MangosteenError("invalid_input", `无效的 Gitee 仓库标识（应为 owner/repo）: ${repo}`, {
      messageKey: "gitee.errInvalidRepo",
      messageParams: { repo },
    });
  }
  return trimmed;
}

export function validateGiteeEnterpriseSlug(enterprise: string): string {
  const trimmed = enterprise.trim();
  if (!GITEE_ENTERPRISE_RE.test(trimmed)) {
    throw new MangosteenError("invalid_input", `无效的 Gitee 企业空间标识: ${enterprise}`, {
      messageKey: "gitee.errInvalidEnterprise",
      messageParams: { enterprise },
    });
  }
  return trimmed;
}

export function validateGiteeIssueIdent(ident: string): string {
  const trimmed = ident.trim().replace(/^#/, "");
  if (!GITEE_ISSUE_IDENT_RE.test(trimmed)) {
    throw new MangosteenError("invalid_input", `无效的 Gitee 工作项编号: ${ident}`, {
      messageKey: "gitee.errInvalidIssueIdent",
      messageParams: { ident },
    });
  }
  return trimmed.toUpperCase();
}

export function validateGitBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!isValidGitBranchName(trimmed)) {
    throw new MangosteenError("invalid_input", `非法的 Git 分支名: ${branch}`, {
      messageKey: "git.errInvalidBranch",
      messageParams: { branch },
    });
  }
  return trimmed;
}

export function validateGitRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (!GIT_REMOTE_RE.test(trimmed) || trimmed === "HEAD") {
    throw new MangosteenError("invalid_input", `非法的 Git 远程仓库名称: ${remote}`, {
      messageKey: "git.errInvalidRemote",
      messageParams: { remote },
    });
  }
  return trimmed;
}
