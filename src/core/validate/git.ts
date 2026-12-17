import { MangosteenError } from "../errors.ts";

export const GIT_REF_RE = /^[0-9a-f]{7,64}$/i;

export const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export const GITEE_ENTERPRISE_RE = /^[A-Za-z0-9_.-]{1,100}$/;

export const GITEE_ISSUE_IDENT_RE = /^[A-Za-z0-9]{4,16}$/;

export const GIT_BRANCH_RE = /^(?![-.])(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/-]{1,128}(?<!\.lock)(?<![./])$/;

export const GIT_REMOTE_RE = /^(?![-.])(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._-]{1,64}(?<!\.lock)(?<!\.)$/;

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
  if (!GIT_BRANCH_RE.test(trimmed) || trimmed.includes("//") || trimmed === "HEAD") {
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
