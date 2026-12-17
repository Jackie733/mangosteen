import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { MangosteenError } from "./errors.ts";
import { canonicalRoot } from "./fs.ts";
import { getGitRemoteUrl, resolveDefaultBaseBranch } from "./git.ts";
import type {
  ProjectGitHubConfig,
  RemotePrLink,
} from "./types.ts";
import { sanitizeOutput, validateGitBranchName, validateGitHubRepoSlug } from "./validate.ts";

export interface GhExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitHubCommandDeps {
  whichGh?: () => string | null;
  runGh?: (
    ghBin: string,
    args: string[],
    options: { cwd: string; stdin?: string; timeoutMs?: number },
  ) => Promise<GhExecResult>;
  getRemoteUrl?: (root: string) => Promise<string | null>;
  resolveDefaultBaseBranch?: (root: string) => Promise<string | null>;
}

export type GitHubStatusReasonCode = "gh_missing" | "gh_unauthenticated" | "repo_missing";

export interface GitHubEnvironmentStatus {
  ghInstalled: boolean;
  authenticated: boolean;
  account: string | null;
  repo: string | null;
  remoteUrl: string | null;
  defaultBaseBranch: string | null;
  ready: boolean;
  reason: string | null;
  reasonCode?: GitHubStatusReasonCode | null;
  reasonDetail?: string | null;
}

export interface ImportedGitHubIssue {
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
}

function defaultWhichGh(): string | null {
  const found = Bun.which("gh");
  if (found) return found;
  for (const candidate of [
    "/home/linuxbrew/.linuxbrew/bin/gh",
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    "/usr/bin/gh",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function defaultRunGh(
  ghBin: string,
  args: string[],
  options: { cwd: string; stdin?: string; timeoutMs?: number },
): Promise<GhExecResult> {
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(
        ghBin,
        args,
        {
          cwd: options.cwd,
          timeout: options.timeoutMs ?? 25_000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
          env: process.env,
        },
        (error, stdout, stderr) => {
          if (error && typeof (error as NodeJS.ErrnoException).code === "string") {
            reject(error);
            return;
          }
          const code =
            error && typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code ?? 1)
              : 0;
          resolve({
            code,
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          });
        },
      );
      if (options.stdin !== undefined) {
        child.stdin?.end(options.stdin, "utf8");
      } else {
        child.stdin?.end();
      }
    } catch (err) {
      reject(err);
    }
  });
}

function resolveGhRunner(deps?: GitHubCommandDeps) {
  const whichGh = deps?.whichGh ?? defaultWhichGh;
  const runGh = deps?.runGh ?? defaultRunGh;
  return { whichGh, runGh };
}

function assertGhBin(deps?: GitHubCommandDeps): { ghBin: string; runGh: NonNullable<GitHubCommandDeps["runGh"]> } {
  const { whichGh, runGh } = resolveGhRunner(deps);
  const ghBin = whichGh();
  if (!ghBin) {
    throw new MangosteenError("execution_failed", "未在本机检测到 GitHub CLI (gh)，请先安装并执行 gh auth login", {
      messageKey: "github.errGhMissing",
    });
  }
  return { ghBin, runGh };
}

/** Extracts canonical "owner/repo" from SSH or HTTPS GitHub remote URLs, or null if non-GitHub. */
export function parseGitHubRepoFromRemoteUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const raw = remoteUrl.trim();
  if (!raw) return null;

  // git@github.com:Owner/Repo.git
  const scpMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (scpMatch) {
    return `${scpMatch[1]}/${scpMatch[2]}`;
  }

  // https://github.com/Owner/Repo(.git)
  try {
    const parsed = new URL(raw);
    if (parsed.hostname.toLowerCase() === "github.com") {
      const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
      if (segments.length === 2 && segments[0] && segments[1]) {
        const repoName = segments[1].replace(/\.git$/i, "");
        if (/^[A-Za-z0-9_.-]+$/.test(segments[0]) && /^[A-Za-z0-9_.-]+$/.test(repoName)) {
          return `${segments[0]}/${repoName}`;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function parseGitHubIssueRef(
  rawRef: string | number,
  fallbackRepo?: string | null,
): { repo: string | null; number: number } {
  if (typeof rawRef === "number") {
    if (!Number.isSafeInteger(rawRef) || rawRef < 1) {
      throw new MangosteenError("invalid_input", `无效的 Issue 编号: ${rawRef}`, {
        messageKey: "github.errInvalidIssueNumber",
        messageParams: { ref: String(rawRef) },
      });
    }
    return { repo: fallbackRepo ? validateGitHubRepoSlug(fallbackRepo) : null, number: rawRef };
  }

  const trimmed = rawRef.trim();
  const numMatch = /^#?(\d+)$/.exec(trimmed);
  if (numMatch) {
    const num = Number(numMatch[1]);
    if (!Number.isSafeInteger(num) || num < 1) {
      throw new MangosteenError("invalid_input", `无效的 Issue 编号: ${rawRef}`, {
        messageKey: "github.errInvalidIssueNumber",
        messageParams: { ref: String(rawRef) },
      });
    }
    return { repo: fallbackRepo ? validateGitHubRepoSlug(fallbackRepo) : null, number: num };
  }

  // owner/repo#123
  const slugRefMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed);
  if (slugRefMatch) {
    return {
      repo: validateGitHubRepoSlug(slugRefMatch[1]!),
      number: Number(slugRefMatch[2]),
    };
  }

  // https://github.com/owner/repo/issues/123
  try {
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase() === "github.com") {
      const m = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i.exec(url.pathname);
      if (m) {
        return {
          repo: validateGitHubRepoSlug(`${m[1]}/${m[2]}`),
          number: Number(m[3]),
        };
      }
    }
  } catch {
    // Fall through to error.
  }

  throw new MangosteenError("invalid_input", "请输入有效的 GitHub Issue 编号（如 #42）或完整 Issue URL", {
    messageKey: "github.errInvalidIssueRef",
  });
}

function parseUrlLastNumber(text: string): { url: string; number: number } | null {
  const urlMatch = /(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/(\d+))/i.exec(text);
  if (!urlMatch) return null;
  const num = Number(urlMatch[2]);
  if (!Number.isSafeInteger(num) || num < 1) return null;
  return { url: urlMatch[1]!, number: num };
}

export async function inspectGitHubEnvironment(
  root: string,
  config?: ProjectGitHubConfig,
  deps?: GitHubCommandDeps,
): Promise<GitHubEnvironmentStatus> {
  const base = canonicalRoot(root);
  const { whichGh, runGh } = resolveGhRunner(deps);
  const ghBin = whichGh();

  const remoteUrl = deps?.getRemoteUrl ? await deps.getRemoteUrl(base) : await getGitRemoteUrl(base);
  const detectedRepo = parseGitHubRepoFromRemoteUrl(remoteUrl);
  const repo = config?.repo ? validateGitHubRepoSlug(config.repo) : detectedRepo;

  const detectedBase = deps?.resolveDefaultBaseBranch
    ? await deps.resolveDefaultBaseBranch(base)
    : await resolveDefaultBaseBranch(base);
  let defaultBaseBranch = config?.defaultBaseBranch ?? detectedBase;

  if (!ghBin) {
    return {
      ghInstalled: false,
      authenticated: false,
      account: null,
      repo,
      remoteUrl,
      defaultBaseBranch,
      ready: false,
      reason: "本机未安装 gh CLI，无法执行 GitHub Issue / PR 同步",
      reasonCode: "gh_missing",
      reasonDetail: null,
    };
  }

  let authenticated = false;
  let account: string | null = null;
  try {
    const authRes = await runGh(ghBin, ["auth", "status"], { cwd: base, timeoutMs: 8_000 });
    const combined = `${authRes.stdout}\n${authRes.stderr}`;
    authenticated = authRes.code === 0;
    const accMatch = /Logged in to [^\s]+ account ([A-Za-z0-9_-]+)/i.exec(combined);
    if (accMatch) account = accMatch[1]!;
  } catch {
    authenticated = false;
  }

  if (authenticated && repo && !defaultBaseBranch) {
    try {
      const viewRes = await runGh(ghBin, ["repo", "view", repo, "--json", "defaultBranchRef"], {
        cwd: base,
        timeoutMs: 10_000,
      });
      if (viewRes.code === 0) {
        const parsed = JSON.parse(viewRes.stdout) as { defaultBranchRef?: { name?: string } };
        if (parsed.defaultBranchRef?.name) {
          defaultBaseBranch = parsed.defaultBranchRef.name;
        }
      }
    } catch {
      // Ignore remote repo metadata lookup failure.
    }
  }

  let reason: string | null = null;
  let reasonCode: GitHubStatusReasonCode | null = null;
  if (!authenticated) {
    reason = "gh CLI 尚未登录，请先在终端运行 gh auth login";
    reasonCode = "gh_unauthenticated";
  } else if (!repo) {
    reason = "当前项目尚未配置 GitHub 仓库（未检测到 github.com origin 远端，也可在项目设置中手动指定 owner/repo）";
    reasonCode = "repo_missing";
  }

  return {
    ghInstalled: true,
    authenticated,
    account,
    repo,
    remoteUrl,
    defaultBaseBranch: defaultBaseBranch ?? "main",
    ready: authenticated && Boolean(repo),
    reason,
    reasonCode,
    reasonDetail: null,
  };
}

/** Maps GitHub CLI readiness diagnostics into structured error message details. */
export function buildGitHubReasonMessageDetails(
  status: Pick<GitHubEnvironmentStatus, "ghInstalled" | "authenticated" | "repo" | "reasonCode">,
): { messageKey: string } {
  if (!status.ghInstalled || status.reasonCode === "gh_missing") {
    return { messageKey: "github.reasonGhMissing" };
  }
  if (!status.authenticated || status.reasonCode === "gh_unauthenticated") {
    return { messageKey: "github.reasonGhUnauthenticated" };
  }
  return { messageKey: "github.reasonRepoMissing" };
}

export interface RemoteIssueLink {
  number: number | string;
  url: string;
  title: string;
  state: "open" | "closed";
  lastSyncedAt: number;
}

export async function createGitHubIssue(
  input: {
    root: string;
    repo: string;
    title: string;
    body: string;
    labels?: string[];
  },
  deps?: GitHubCommandDeps,
): Promise<RemoteIssueLink> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  const { ghBin, runGh } = assertGhBin(deps);
  const cleanTitle = sanitizeOutput(input.title.trim(), 240).text.replace(/[\r\n]+/g, " ").trim();
  const cleanBody = sanitizeOutput(input.body.trim(), 32_000).text;
  if (!cleanTitle) {
    throw new MangosteenError("invalid_input", "GitHub Issue 标题不能为空", {
      messageKey: "github.errIssueTitleRequired",
    });
  }

  const buildArgs = (labels?: string[]) => {
    const args = ["issue", "create", "--repo", repo, "--title", cleanTitle, "--body-file", "-"];
    for (const lbl of labels ?? []) {
      const cleanLbl = lbl.trim();
      if (cleanLbl && /^[A-Za-z0-9:._/-]{1,40}$/.test(cleanLbl)) {
        args.push("--label", cleanLbl);
      }
    }
    return args;
  };

  let res = await runGh(ghBin, buildArgs(input.labels), { cwd: base, stdin: cleanBody });
  if (res.code !== 0 && input.labels && input.labels.length > 0 && /label/i.test(`${res.stderr}\n${res.stdout}`)) {
    // Retry without labels when target repo hasn't pre-created custom labels.
    res = await runGh(ghBin, buildArgs(undefined), { cwd: base, stdin: cleanBody });
  }
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 800).text;
    throw new MangosteenError("execution_failed", `创建 GitHub Issue 失败: ${msg || "gh issue create 返回非零"}`, {
      messageKey: msg ? "github.errCreateIssueFailedDetail" : "github.errCreateIssueFailed",
      ...(msg ? { messageParams: { detail: msg } } : {}),
    });
  }

  const parsed = parseUrlLastNumber(`${res.stdout}\n${res.stderr}`);
  if (!parsed) {
    const raw = sanitizeOutput(res.stdout, 300).text;
    throw new MangosteenError("execution_failed", `GitHub Issue 已创建但无法解析返回 URL: ${raw}`, {
      messageKey: "github.errCreateIssueBadUrl",
      messageParams: { raw },
    });
  }
  return {
    number: parsed.number,
    url: parsed.url,
    title: cleanTitle,
    state: "open",
    lastSyncedAt: Date.now(),
  };
}

export async function viewGitHubIssue(
  input: { root: string; repo?: string | null; issueRef: string | number },
  deps?: GitHubCommandDeps,
): Promise<ImportedGitHubIssue> {
  const base = canonicalRoot(input.root);
  const { repo: parsedRepo, number } = parseGitHubIssueRef(input.issueRef, input.repo);
  if (!parsedRepo) {
    throw new MangosteenError("invalid_input", "无法确定目标 GitHub 仓库，请先配置 origin 远端或提供完整 Issue URL", {
      messageKey: "github.errMissingRepo",
    });
  }
  const { ghBin, runGh } = assertGhBin(deps);
  const res = await runGh(
    ghBin,
    ["issue", "view", String(number), "--repo", parsedRepo, "--json", "number,title,body,url,state,labels"],
    { cwd: base },
  );
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 600).text;
    throw new MangosteenError("execution_failed", `读取 GitHub Issue #${number} 失败: ${msg || "未知错误"}`, {
      messageKey: msg ? "github.errViewIssueFailedDetail" : "github.errViewIssueFailed",
      messageParams: msg ? { number, detail: msg } : { number },
    });
  }
  let parsed: {
    number?: number;
    title?: string;
    body?: string;
    url?: string;
    state?: string;
    labels?: Array<{ name?: string }>;
  };
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    throw new MangosteenError("execution_failed", "无法解析 gh issue view 返回的 JSON", {
      messageKey: "github.errIssueJsonInvalid",
    });
  }
  const num = parsed.number ?? number;
  const title = sanitizeOutput(String(parsed.title ?? `Issue #${num}`), 300).text.trim();
  const body = sanitizeOutput(String(parsed.body ?? ""), 64 * 1024).text.trim();
  const url = typeof parsed.url === "string" && parsed.url.startsWith("https://")
    ? parsed.url
    : `https://github.com/${parsedRepo}/issues/${num}`;
  const state: "open" | "closed" = String(parsed.state ?? "").toUpperCase() === "CLOSED" ? "closed" : "open";
  const labels = Array.isArray(parsed.labels)
    ? parsed.labels.map((l) => l.name).filter((n): n is string => typeof n === "string" && n.trim().length > 0)
    : [];
  return { repo: parsedRepo, number: num, url, title, body, state, labels };
}

export async function commentOnGitHubIssue(
  input: { root: string; repo: string; issueNumber: number; body: string },
  deps?: GitHubCommandDeps,
): Promise<void> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  if (!Number.isSafeInteger(input.issueNumber) || input.issueNumber < 1) {
    throw new MangosteenError("invalid_input", `无效的 Issue 编号: ${input.issueNumber}`, {
      messageKey: "github.errInvalidIssueNumber",
      messageParams: { ref: String(input.issueNumber) },
    });
  }
  const cleanBody = sanitizeOutput(input.body.trim(), 24_000).text;
  if (!cleanBody) return;
  const { ghBin, runGh } = assertGhBin(deps);
  const res = await runGh(
    ghBin,
    ["issue", "comment", String(input.issueNumber), "--repo", repo, "--body-file", "-"],
    { cwd: base, stdin: cleanBody },
  );
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 600).text;
    throw new MangosteenError("execution_failed", `向 Issue #${input.issueNumber} 发送评论失败: ${msg || "未知错误"}`, {
      messageKey: msg ? "github.errCommentIssueFailedDetail" : "github.errCommentIssueFailed",
      messageParams: msg ? { number: input.issueNumber, detail: msg } : { number: input.issueNumber },
    });
  }
}

export async function setGitHubIssueState(
  input: { root: string; repo: string; issueNumber: number; state: "open" | "closed"; comment?: string },
  deps?: GitHubCommandDeps,
): Promise<void> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  if (!Number.isSafeInteger(input.issueNumber) || input.issueNumber < 1) {
    throw new MangosteenError("invalid_input", `无效的 Issue 编号: ${input.issueNumber}`, {
      messageKey: "github.errInvalidIssueNumber",
      messageParams: { ref: String(input.issueNumber) },
    });
  }
  const { ghBin, runGh } = assertGhBin(deps);
  const cmd = input.state === "closed" ? "close" : "reopen";
  const args = ["issue", cmd, String(input.issueNumber), "--repo", repo];
  if (input.comment?.trim()) {
    args.push("--comment", sanitizeOutput(input.comment.trim(), 2000).text);
  }
  const res = await runGh(ghBin, args, { cwd: base });
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 600).text;
    throw new MangosteenError("execution_failed", `更新 Issue #${input.issueNumber} 状态失败: ${msg || "未知错误"}`, {
      messageKey: msg ? "github.errUpdateIssueFailedDetail" : "github.errUpdateIssueFailed",
      messageParams: msg ? { number: input.issueNumber, detail: msg } : { number: input.issueNumber },
    });
  }
}

export async function findOpenPrForBranch(
  input: { root: string; repo: string; headBranch: string },
  deps?: GitHubCommandDeps,
): Promise<RemotePrLink | null> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  const headBranch = validateGitBranchName(input.headBranch);
  const { ghBin, runGh } = assertGhBin(deps);
  const res = await runGh(
    ghBin,
    [
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      headBranch,
      "--state",
      "open",
      "--json",
      "number,url,title,state,baseRefName,headRefName",
    ],
    { cwd: base },
  );
  if (res.code !== 0) return null;
  try {
    const list = JSON.parse(res.stdout) as Array<{
      number?: number;
      url?: string;
      title?: string;
      state?: string;
      baseRefName?: string;
      headRefName?: string;
    }>;
    const first = Array.isArray(list) ? list[0] : undefined;
    if (!first || typeof first.number !== "number" || typeof first.url !== "string") return null;
    return {
      number: first.number,
      url: first.url,
      title: String(first.title ?? `PR #${first.number}`),
      headBranch: String(first.headRefName ?? headBranch),
      baseBranch: String(first.baseRefName ?? "main"),
      state: "open",
      mergedAt: null,
      lastSyncedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function createOrUpdateGitHubPr(
  input: {
    root: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
    title: string;
    body?: string;
    defaultCreateBody?: string;
  },
  deps?: GitHubCommandDeps,
): Promise<RemotePrLink & { created: boolean }> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  const headBranch = validateGitBranchName(input.headBranch);
  const baseBranch = validateGitBranchName(input.baseBranch);
  if (headBranch === baseBranch) {
    throw new MangosteenError("invalid_input", `源分支与目标分支不能同为 ${baseBranch}，请先创建特性分支`, {
      messageKey: "gitee.errSameBranch",
      messageParams: { baseBranch },
    });
  }
  const cleanTitle = sanitizeOutput(input.title.trim(), 240).text.replace(/[\r\n]+/g, " ").trim();
  const hasExplicitBody = input.body !== undefined;
  const cleanBody = sanitizeOutput((input.body ?? input.defaultCreateBody ?? "").trim(), 40_000).text;
  if (!cleanTitle) {
    throw new MangosteenError("invalid_input", "PR 标题不能为空", {
      messageKey: "gitee.errPrTitleRequired",
    });
  }

  const { ghBin, runGh } = assertGhBin(deps);
  const existing = await findOpenPrForBranch({ root: base, repo, headBranch }, deps);
  if (existing) {
    const editArgs = hasExplicitBody
      ? ["pr", "edit", String(existing.number), "--repo", repo, "--title", cleanTitle, "--body-file", "-"]
      : ["pr", "edit", String(existing.number), "--repo", repo, "--title", cleanTitle];
    const editRes = await runGh(
      ghBin,
      editArgs,
      hasExplicitBody ? { cwd: base, stdin: cleanBody } : { cwd: base },
    );
    if (editRes.code !== 0) {
      const msg = sanitizeOutput(editRes.stderr.trim() || editRes.stdout.trim(), 600).text;
      throw new MangosteenError("execution_failed", `更新已有 PR #${existing.number} 失败: ${msg || "未知错误"}`, {
        messageKey: msg ? "github.errEditPrFailedDetail" : "github.errEditPrFailed",
        messageParams: msg ? { number: existing.number, detail: msg } : { number: existing.number },
      });
    }
    return {
      ...existing,
      title: cleanTitle,
      baseBranch,
      lastSyncedAt: Date.now(),
      created: false,
    };
  }

  const res = await runGh(
    ghBin,
    [
      "pr",
      "create",
      "--repo",
      repo,
      "--base",
      baseBranch,
      "--head",
      headBranch,
      "--title",
      cleanTitle,
      "--body-file",
      "-",
    ],
    { cwd: base, stdin: cleanBody },
  );
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 800).text;
    throw new MangosteenError("execution_failed", `创建 GitHub PR 失败: ${msg || "gh pr create 返回非零"}`, {
      messageKey: msg ? "github.errCreatePrFailedDetail" : "github.errCreatePrFailed",
      ...(msg ? { messageParams: { detail: msg } } : {}),
    });
  }

  const parsed = parseUrlLastNumber(`${res.stdout}\n${res.stderr}`);
  if (parsed) {
    return {
      number: parsed.number,
      url: parsed.url,
      title: cleanTitle,
      headBranch,
      baseBranch,
      state: "open",
      mergedAt: null,
      lastSyncedAt: Date.now(),
      created: true,
    };
  }

  const viewed = await findOpenPrForBranch({ root: base, repo, headBranch }, deps);
  if (!viewed) {
    throw new MangosteenError("execution_failed", "PR 已提交但无法获取 PR 编号与 URL", {
      messageKey: "github.errCreatePrMissingUrl",
    });
  }
  return { ...viewed, created: true };
}

export async function viewGitHubPr(
  input: { root: string; repo: string; prNumber: number },
  deps?: GitHubCommandDeps,
): Promise<RemotePrLink> {
  const base = canonicalRoot(input.root);
  const repo = validateGitHubRepoSlug(input.repo);
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
    throw new MangosteenError("invalid_input", `无效的 PR 编号: ${input.prNumber}`, {
      messageKey: "gitee.errInvalidPrNumber",
      messageParams: { prNumber: String(input.prNumber) },
    });
  }
  const { ghBin, runGh } = assertGhBin(deps);
  const res = await runGh(
    ghBin,
    [
      "pr",
      "view",
      String(input.prNumber),
      "--repo",
      repo,
      "--json",
      "number,url,title,state,mergedAt,mergeCommit,baseRefName,headRefName,headRefOid,statusCheckRollup",
    ],
    { cwd: base },
  );
  if (res.code !== 0) {
    const msg = sanitizeOutput(res.stderr.trim() || res.stdout.trim(), 600).text;
    throw new MangosteenError("execution_failed", `查询 PR #${input.prNumber} 状态失败: ${msg || "未知错误"}`, {
      messageKey: msg ? "github.errViewPrFailedDetail" : "github.errViewPrFailed",
      messageParams: msg ? { number: input.prNumber, detail: msg } : { number: input.prNumber },
    });
  }
  let parsed: {
    number?: number;
    url?: string;
    title?: string;
    state?: string;
    mergedAt?: string | null;
    mergeCommit?: { oid?: string } | null;
    baseRefName?: string;
    headRefName?: string;
    headRefOid?: string | null;
    statusCheckRollup?: Array<{
      name?: string;
      context?: string;
      status?: string;
      conclusion?: string | null;
      state?: string;
    }> | null;
  };
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    throw new MangosteenError("execution_failed", "无法解析 gh pr view 返回的 JSON", {
      messageKey: "github.errPrJsonInvalid",
    });
  }

  const rawState = String(parsed.state ?? "").toUpperCase();
  const state: "open" | "merged" | "closed" =
    rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : "open";
  const mergedAt = parsed.mergedAt ? Date.parse(parsed.mergedAt) || Date.now() : null;
  const headRefOid =
    typeof parsed.headRefOid === "string" && /^[0-9a-f]{40,64}$/i.test(parsed.headRefOid)
      ? parsed.headRefOid
      : null;

  let ciStatus: RemotePrLink["ciStatus"] = null;
  const ciFailedNames: string[] = [];
  if (Array.isArray(parsed.statusCheckRollup) && parsed.statusCheckRollup.length > 0) {
    let hasPending = false;
    let hasSuccess = false;
    for (const item of parsed.statusCheckRollup) {
      if (!item || typeof item !== "object") continue;
      const checkName = String(item.name || item.context || "CI").trim();
      const conclusion = String(item.conclusion ?? "").toUpperCase();
      const checkStatus = String(item.status ?? "").toUpperCase();
      const ctxState = String(item.state ?? "").toUpperCase();

      if (
        conclusion === "FAILURE" ||
        conclusion === "TIMED_OUT" ||
        conclusion === "STARTUP_FAILURE" ||
        conclusion === "ACTION_REQUIRED" ||
        ctxState === "FAILURE" ||
        ctxState === "ERROR"
      ) {
        if (!ciFailedNames.includes(checkName)) ciFailedNames.push(checkName);
      } else if (
        checkStatus === "QUEUED" ||
        checkStatus === "IN_PROGRESS" ||
        checkStatus === "PENDING" ||
        checkStatus === "WAITING" ||
        ctxState === "PENDING" ||
        ctxState === "EXPECTED"
      ) {
        hasPending = true;
      } else if (conclusion === "SUCCESS" || ctxState === "SUCCESS") {
        hasSuccess = true;
      }
    }
    if (ciFailedNames.length > 0) ciStatus = "failure";
    else if (hasPending) ciStatus = "pending";
    else if (hasSuccess) ciStatus = "success";
    else ciStatus = "neutral";
  }

  return {
    number: parsed.number ?? input.prNumber,
    url:
      typeof parsed.url === "string" && parsed.url.startsWith("https://")
        ? parsed.url
        : `https://github.com/${repo}/pull/${input.prNumber}`,
    title: sanitizeOutput(String(parsed.title ?? `PR #${input.prNumber}`), 300).text,
    headBranch: String(parsed.headRefName ?? ""),
    baseBranch: String(parsed.baseRefName ?? "main"),
    state,
    mergedAt,
    mergeCommit: typeof parsed.mergeCommit?.oid === "string" && /^[0-9a-f]{40,64}$/i.test(parsed.mergeCommit.oid)
      ? parsed.mergeCommit.oid : null,
    ...(headRefOid ? { headRefOid } : {}),
    ...(ciStatus ? { ciStatus } : {}),
    ...(ciFailedNames.length > 0 ? { ciFailedNames: ciFailedNames.slice(0, 12) } : {}),
    lastSyncedAt: Date.now(),
  };
}
