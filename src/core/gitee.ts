import { MangosteenError } from "./errors.ts";
import { canonicalRoot } from "./fs.ts";
import { getGitRemoteUrl, resolveDefaultBaseBranch } from "./git.ts";
import type { ProjectGiteeConfig, RemotePrLink } from "./types.ts";
import {
  sanitizeOutput,
  validateGitBranchName,
  validateGiteeEnterpriseSlug,
  validateGiteeRepoSlug,
} from "./validate.ts";

const GITEE_ENTERPRISE_API_BASE = "https://api.gitee.com/enterprises";
const DEFAULT_TIMEOUT_MS = 15_000;
const METADATA_PAGE_SIZE = 100;
const MAX_PR_SCAN_PAGES = 20;

export type GiteeFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface GiteeApiDeps {
  fetch?: GiteeFetchFn;
  getRemoteUrl?: (root: string) => Promise<string | null>;
  resolveDefaultBaseBranch?: (root: string) => Promise<string | null>;
  /** Explicit override for tests or project-scoped Hub secrets; `null` disables enterprise access even when the env token exists. */
  enterpriseToken?: string | null;
}

export type GiteeStatusReasonCode =
  | "token_missing"
  | "auth_invalid_response"
  | "auth_failed"
  | "network_failed"
  | "enterprise_not_accessible"
  | "repo_missing"
  | "repo_not_accessible";

export interface GiteeEnvironmentStatus {
  tokenConfigured: boolean;
  authenticated: boolean;
  account: string | null;
  accountName: string | null;
  repo: string | null;
  detectedRepo: string | null;
  repoAccessible: boolean | null;
  enterprise: string | null;
  detectedEnterprise: string | null;
  defaultBaseBranch: string | null;
  ready: boolean;
  reason: string | null;
  reasonCode: GiteeStatusReasonCode | null;
  reasonDetail: string | null;
  httpStatus: number | null;
}

/** Extracts canonical "owner/repo" from SSH or HTTPS Gitee remote URLs, or null if non-Gitee. */
export function parseGiteeRepoFromRemoteUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const raw = remoteUrl.trim();
  if (!raw) return null;

  const scpMatch = /^(?:ssh:\/\/)?git@gitee\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (scpMatch) {
    return `${scpMatch[1]}/${scpMatch[2]}`;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.hostname.toLowerCase() === "gitee.com") {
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

export function extractGiteeOwner(repoSlug: string | null | undefined): string | null {
  if (!repoSlug) return null;
  const slashIdx = repoSlug.indexOf("/");
  if (slashIdx <= 0) return null;
  return repoSlug.slice(0, slashIdx);
}

interface Enterprise {
  id: number;
  path: string;
}

interface Page<T> {
  total_count: number;
  data: T[];
}

interface RawProject {
  id?: number;
  path_with_namespace?: string;
}

interface RawPr {
  id?: number;
  iid?: number;
  title?: string;
  body?: string;
  state?: string;
  merged_at?: string | null;
  source_branch?: { branch?: string } | string;
  target_branch?: { branch?: string } | string;
}

function isId(value: unknown, allowZero = false): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1);
}

function requireEnterpriseToken(deps?: GiteeApiDeps): string {
  const raw = deps?.enterpriseToken !== undefined ? deps.enterpriseToken : process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
  const token = raw?.trim() || null;
  if (!token) {
    throw new MangosteenError("invalid_input", "请配置服务端 GITEE_ENT_MCP_ACCESS_TOKEN 企业访问令牌", {
      messageKey: "gitee.errEnterpriseTokenMissing",
      upstreamErrorCode: "gitee_enterprise_token_missing",
    });
  }
  return token;
}

function invalidResponse(): MangosteenError {
  return new MangosteenError("execution_failed", "Gitee 企业 API 返回了无效数据", {
    upstreamErrorCode: "gitee_enterprise_invalid_response",
  });
}

function createTransport(token: string, deps?: GiteeApiDeps) {
  function clean(value: string, maxBytes: number): string {
    return sanitizeOutput(value.split(token).join("[REDACTED]"), maxBytes).text;
  }

  async function request<T>(
    apiPath: string,
    params?: URLSearchParams,
    options: { method?: "GET" | "POST" | "PUT"; body?: unknown } = {},
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    let response: Response;
    let text: string;
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "mcp-gitee-ent mangosteen",
      };
      if (options.body !== undefined) headers["Content-Type"] = "application/json";
      response = await (deps?.fetch ?? fetch)(`${GITEE_ENTERPRISE_API_BASE}${apiPath}${params ? `?${params}` : ""}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        redirect: "error",
      });
      text = await response.text();
    } catch (error) {
      const detail = clean(error instanceof Error ? error.message : String(error), 300);
      throw new MangosteenError("execution_failed", `连接 Gitee 企业 API 失败: ${detail}`, {
        upstreamErrorCode: "gitee_enterprise_network_error",
        upstreamDetail: detail,
      });
    } finally {
      clearTimeout(timer);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      if (response.ok) throw invalidResponse();
    }
    if (!response.ok) {
      const message =
        data && typeof data === "object" && "message" in data && typeof data.message === "string"
          ? data.message
          : data && typeof data === "object" && "messages" in data && Array.isArray(data.messages)
            ? data.messages.join("; ")
            : text;
      const detail = clean(message || `HTTP ${response.status}`, 400);
      throw new MangosteenError("execution_failed", `Gitee 企业 API 请求失败 (${response.status}): ${detail}`, {
        httpStatus: response.status,
        upstreamErrorCode: "gitee_enterprise_http_error",
        upstreamStatus: response.status,
        upstreamDetail: detail,
      });
    }
    return data as T;
  }

  async function page<T>(apiPath: string, params: URLSearchParams): Promise<Page<T>> {
    const result = await request<Page<T>>(apiPath, params);
    if (!result || !Array.isArray(result.data) || !isId(result.total_count, true)) throw invalidResponse();
    return result;
  }

  async function resolveEnterprise(slug: string): Promise<Enterprise> {
    let currentPage = 1;
    let total: number;
    do {
      const result = await page<Enterprise>(
        "/list",
        new URLSearchParams({ page: String(currentPage), per_page: String(METADATA_PAGE_SIZE) }),
      );
      const match = result.data.find(
        (item) => typeof item.path === "string" && item.path.toLowerCase() === slug.toLowerCase(),
      );
      if (match) {
        if (!isId(match.id)) throw invalidResponse();
        return { id: match.id, path: validateGiteeEnterpriseSlug(match.path) };
      }
      total = result.total_count;
      currentPage++;
    } while ((currentPage - 1) * METADATA_PAGE_SIZE < total);
    throw new MangosteenError("not_found", "企业访问令牌无法访问配置的 Gitee 企业空间，请检查企业标识和令牌权限", {
      upstreamErrorCode: "gitee_enterprise_not_accessible",
    });
  }

  async function projectId(enterprise: Enterprise, repo: string): Promise<number> {
    const repoName = repo.split("/")[1] ?? repo;
    const result = await page<RawProject>(
      `/${enterprise.id}/projects`,
      new URLSearchParams({ search: repoName, per_page: String(METADATA_PAGE_SIZE) }),
    );
    const match = result.data.find(
      (project) =>
        typeof project.path_with_namespace === "string" &&
        project.path_with_namespace.toLowerCase() === repo.toLowerCase(),
    );
    if (!match || !isId(match.id)) {
      throw new MangosteenError("not_found", `企业访问令牌无法访问仓库 ${repo}`, {
        upstreamErrorCode: "gitee_enterprise_project_not_accessible",
      });
    }
    return match.id;
  }

  return { request, page, resolveEnterprise, projectId };
}

function enterpriseSlug(enterprise: string | null | undefined, repo?: string | null): string {
  const slug = enterprise
    ? validateGiteeEnterpriseSlug(enterprise)
    : extractGiteeOwner(repo ? validateGiteeRepoSlug(repo) : null);
  if (!slug) {
    throw new MangosteenError("invalid_input", "无法确定 Gitee 企业空间，请在项目设置中配置企业空间标识", {
      messageKey: "gitee.errMissingScope",
    });
  }
  return slug;
}

function mapPr(raw: RawPr, repo: string): RemotePrLink {
  if (!isId(raw.id) || !isId(raw.iid)) {
    throw new MangosteenError("execution_failed", "Gitee 企业 PR 返回了无效的标识", {
      messageKey: "gitee.errPrMissingNumber",
    });
  }
  const rawState = String(raw.state ?? "").toLowerCase();
  const state: "open" | "merged" | "closed" =
    rawState === "merged" ? "merged" : rawState === "closed" ? "closed" : "open";
  const headBranch = typeof raw.source_branch === "string" ? raw.source_branch : (raw.source_branch?.branch ?? "");
  const baseBranch = typeof raw.target_branch === "string" ? raw.target_branch : (raw.target_branch?.branch ?? "master");
  return {
    number: raw.iid,
    providerId: raw.id,
    url: `https://gitee.com/${repo}/pulls/${raw.iid}`,
    title: sanitizeOutput(String(raw.title ?? `PR !${raw.iid}`), 300).text,
    headBranch,
    baseBranch,
    state,
    mergedAt: raw.merged_at ? Date.parse(raw.merged_at) || Date.now() : null,
    mergeCommit: null,
    lastSyncedAt: Date.now(),
  };
}

async function listPullRequests(
  transport: ReturnType<typeof createTransport>,
  enterpriseId: number,
  projectId: number,
  state: "opened" | "closed" | "merged" | null,
): Promise<{ items: RawPr[]; total: number }> {
  const items: RawPr[] = [];
  let pageNo = 1;
  let total: number;
  do {
    const params = new URLSearchParams({ page: String(pageNo), per_page: String(METADATA_PAGE_SIZE) });
    if (state) params.set("state", state);
    const result = await transport.page<RawPr>(`/${enterpriseId}/projects/${projectId}/pull_requests`, params);
    items.push(...result.data);
    total = result.total_count;
    pageNo++;
  } while ((pageNo - 1) * METADATA_PAGE_SIZE < total && pageNo <= MAX_PR_SCAN_PAGES);
  return { items, total };
}

export async function createOrUpdateGiteePr(
  input: {
    repo: string;
    enterprise?: string | null;
    headBranch: string;
    baseBranch: string;
    title: string;
    body?: string;
    defaultCreateBody?: string;
  },
  deps?: GiteeApiDeps,
): Promise<RemotePrLink & { created: boolean }> {
  const repo = validateGiteeRepoSlug(input.repo);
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

  const token = requireEnterpriseToken(deps);
  const transport = createTransport(token, deps);
  const enterprise = await transport.resolveEnterprise(enterpriseSlug(input.enterprise, repo));
  const projectId = await transport.projectId(enterprise, repo);
  const { items } = await listPullRequests(transport, enterprise.id, projectId, "opened");
  const existing = items.find((item) => {
    const head = typeof item.source_branch === "string" ? item.source_branch : item.source_branch?.branch;
    const base = typeof item.target_branch === "string" ? item.target_branch : item.target_branch?.branch;
    return head === headBranch && base === baseBranch;
  });
  if (existing) {
    if (!isId(existing.id)) throw invalidResponse();
    const updated = await transport.request<RawPr>(
      `/${enterprise.id}/projects/${projectId}/pull_requests/${existing.id}`,
      undefined,
      {
        method: "PUT",
        body: hasExplicitBody ? { title: cleanTitle, body: cleanBody } : { title: cleanTitle },
      },
    );
    return { ...mapPr(updated, repo), created: false };
  }

  const created = await transport.request<RawPr | RawPr[]>(
    `/${enterprise.id}/projects/${projectId}/pull_requests`,
    undefined,
    {
      method: "POST",
      body: {
        source_branch: headBranch,
        target_branch: baseBranch,
        title: cleanTitle,
        body: cleanBody,
        prune_branch: 0,
      },
    },
  );
  const raw = Array.isArray(created) ? created[0] : created;
  if (!raw) {
    throw new MangosteenError("execution_failed", "Gitee PR 已请求创建但未返回有效 PR 编号", {
      messageKey: "gitee.errPrMissingNumber",
    });
  }
  return { ...mapPr(raw, repo), created: true };
}

export async function viewGiteePr(
  input: { repo: string; enterprise?: string | null; prNumber: number; providerId?: number | null },
  deps?: GiteeApiDeps,
): Promise<RemotePrLink> {
  const repo = validateGiteeRepoSlug(input.repo);
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
    throw new MangosteenError("invalid_input", `无效的 PR 编号: ${input.prNumber}`, {
      messageKey: "gitee.errInvalidPrNumber",
      messageParams: { prNumber: String(input.prNumber) },
    });
  }
  const token = requireEnterpriseToken(deps);
  const transport = createTransport(token, deps);
  const enterprise = await transport.resolveEnterprise(enterpriseSlug(input.enterprise, repo));
  const projectId = await transport.projectId(enterprise, repo);
  if (isId(input.providerId)) {
    const detail = await transport.request<RawPr>(
      `/${enterprise.id}/projects/${projectId}/pull_requests/${input.providerId}`,
    );
    return mapPr(detail, repo);
  }
  const { items } = await listPullRequests(transport, enterprise.id, projectId, null);
  const match = items.find((pr) => pr.iid === input.prNumber);
  if (!match) {
    throw new MangosteenError("not_found", `未找到 Gitee PR !${input.prNumber}`, {
      messageKey: "gitee.errInvalidPrNumber",
      messageParams: { prNumber: String(input.prNumber) },
    });
  }
  return mapPr(match, repo);
}

interface RawUser {
  id?: number;
  login?: string;
  name?: string;
}

function resolveEnterpriseTokenOrNull(deps?: GiteeApiDeps): string | null {
  const raw = deps?.enterpriseToken !== undefined ? deps.enterpriseToken : process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
  return raw?.trim() || null;
}

/**
 * Inspects Gitee repository detection and verifies enterprise token + enterprise + repo accessibility.
 * Never returns the raw token; all upstream error details are redacted.
 */
export async function inspectGiteeEnvironment(
  root: string,
  config?: ProjectGiteeConfig | null,
  deps?: GiteeApiDeps,
): Promise<GiteeEnvironmentStatus> {
  const base = canonicalRoot(root);
  const remoteUrl = deps?.getRemoteUrl ? await deps.getRemoteUrl(base) : await getGitRemoteUrl(base);
  const detectedRepo = parseGiteeRepoFromRemoteUrl(remoteUrl);
  const detectedEnterprise = extractGiteeOwner(detectedRepo);

  const repo = config?.repo?.trim() ? validateGiteeRepoSlug(config.repo) : detectedRepo;
  const enterprise = config?.enterprise?.trim()
    ? validateGiteeEnterpriseSlug(config.enterprise)
    : extractGiteeOwner(repo);

  const detectedBase = deps?.resolveDefaultBaseBranch
    ? await deps.resolveDefaultBaseBranch(base)
    : await resolveDefaultBaseBranch(base);
  const defaultBaseBranch = config?.defaultBaseBranch?.trim() || detectedBase || "master";

  const token = resolveEnterpriseTokenOrNull(deps);
  if (!token) {
    return {
      tokenConfigured: false,
      authenticated: false,
      account: null,
      accountName: null,
      repo,
      detectedRepo,
      repoAccessible: null,
      enterprise,
      detectedEnterprise,
      defaultBaseBranch,
      ready: false,
      reason: "尚未配置 Gitee 企业访问令牌（可在项目设置中录入独立令牌，或在 Hub 环境中设置 GITEE_ENT_MCP_ACCESS_TOKEN）",
      reasonCode: "token_missing",
      reasonDetail: null,
      httpStatus: null,
    };
  }

  let authenticated = false;
  let account: string | null = null;
  let accountName: string | null = null;
  let repoAccessible: boolean | null = null;
  let reason: string | null = null;
  let reasonCode: GiteeStatusReasonCode | null = null;
  let reasonDetail: string | null = null;
  let httpStatus: number | null = null;

  const transport = createTransport(token, deps);

  try {
    const user = await transport.request<RawUser>("/users");
    if (user && typeof user.login === "string" && user.login.trim()) {
      authenticated = true;
      account = sanitizeOutput(user.login.trim(), 160).text;
      accountName =
        typeof user.name === "string" && user.name.trim()
          ? sanitizeOutput(user.name.trim(), 160).text
          : account;
    } else {
      reason = "Gitee 企业访问令牌验证未返回有效账号信息";
      reasonCode = "auth_invalid_response";
    }
  } catch (err) {
    if (err instanceof MangosteenError && err.details?.upstreamErrorCode === "gitee_enterprise_http_error") {
      reasonCode = "auth_failed";
      const status = err.details.upstreamStatus ?? err.details.httpStatus;
      httpStatus = typeof status === "number" ? status : null;
      reasonDetail = typeof err.details.upstreamDetail === "string" ? err.details.upstreamDetail : null;
      reason = err.message;
    } else if (err instanceof MangosteenError && err.details?.upstreamErrorCode === "gitee_enterprise_network_error") {
      reasonCode = "network_failed";
      reasonDetail = typeof err.details.upstreamDetail === "string" ? err.details.upstreamDetail : null;
      reason = err.message;
    } else {
      reasonCode = "auth_failed";
      reasonDetail = err instanceof Error ? err.message : null;
      reason = reasonDetail ?? "Gitee 企业访问令牌无效或已过期";
    }
  }

  if (authenticated) {
    if (!enterprise) {
      reason = "尚未配置 Gitee 企业空间标识（请填写企业空间或 Gitee 仓库 owner/repo）";
      reasonCode = "repo_missing";
    } else {
      try {
        const resolvedEnt = await transport.resolveEnterprise(enterprise);
        if (!repo) {
          reason = "尚未配置 Gitee 仓库（未检测到 gitee.com origin 远端，请在项目设置中填写 owner/repo）";
          reasonCode = "repo_missing";
        } else {
          try {
            await transport.projectId(resolvedEnt, repo);
            repoAccessible = true;
          } catch (repoErr) {
            repoAccessible = false;
            reasonCode = "repo_not_accessible";
            reason = repoErr instanceof Error ? repoErr.message : `企业访问令牌无法访问仓库 ${repo}`;
            if (repoErr instanceof MangosteenError && typeof repoErr.details?.upstreamStatus === "number") {
              httpStatus = repoErr.details.upstreamStatus;
            }
          }
        }
      } catch (entErr) {
        reasonCode = "enterprise_not_accessible";
        reason = entErr instanceof Error ? entErr.message : `企业访问令牌无法访问企业空间 ${enterprise}`;
        if (entErr instanceof MangosteenError && typeof entErr.details?.upstreamStatus === "number") {
          httpStatus = entErr.details.upstreamStatus;
        }
      }
    }
  }

  return {
    tokenConfigured: true,
    authenticated,
    account,
    accountName,
    repo,
    detectedRepo,
    repoAccessible,
    enterprise,
    detectedEnterprise,
    defaultBaseBranch,
    ready: authenticated && Boolean(enterprise) && Boolean(repo) && repoAccessible === true,
    reason,
    reasonCode,
    reasonDetail,
    httpStatus,
  };
}
