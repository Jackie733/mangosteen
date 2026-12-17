import { MangosteenError } from "./errors.ts";
import { canonicalRoot } from "./fs.ts";
import { getGitRemoteUrl, resolveDefaultBaseBranch } from "./git.ts";
import { parseGitHubRepoFromRemoteUrl } from "./github.ts";
import type { GitRemoteProvider, ProjectGiteeConfig, RemotePrLink } from "./types.ts";
import {
  sanitizeOutput,
  validateGitBranchName,
  validateGiteeEnterpriseSlug,
  validateGiteeIssueIdent,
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
  /** Explicit override for tests; `null` disables enterprise access even when the env token exists. */
  enterpriseToken?: string | null;
}

export type GiteeStatusReasonCode =
  | "token_missing"
  | "auth_invalid_response"
  | "auth_failed"
  | "network_failed"
  | "repo_missing";

export interface GiteeEnvironmentStatus {
  tokenConfigured: boolean;
  authenticated: boolean;
  account: string | null;
  accountName: string | null;
  repo: string | null;
  enterprise: string | null;
  remoteUrl: string | null;
  defaultBaseBranch: string | null;
  ready: boolean;
  reason: string | null;
  reasonCode?: GiteeStatusReasonCode | null;
  reasonDetail?: string | null;
  httpStatus?: number | null;
}

export interface GiteeIssueItem {
  ident: string;
  url: string;
  title: string;
  body: string;
  state: "open" | "progressing" | "closed" | "rejected";
  stateId?: number;
  stateName?: string;
  issueType?: string;
  labels: string[];
  assignee?: string | null;
  creator?: string | null;
  repository?: string | null;
  enterprise?: string | null;
  programId?: number;
  programName?: string | null;
  /** False when the item came from a list endpoint that omits the description. */
  bodyLoaded?: boolean;
  updatedAt: string;
  createdAt?: string;
}

export interface GiteeImportState {
  id: number;
  name: string;
  color?: string;
  icon?: string;
  serial?: number;
}

export interface GiteeImportProgram {
  id: number;
  name: string;
  color?: string;
}

export interface GiteeImportOptions {
  enterpriseEnabled: boolean;
  states: GiteeImportState[];
  programs: GiteeImportProgram[];
}

export type GiteeIssueFilter = "assigned" | "created" | "collaborator" | "all";

/** Extracts canonical "owner/repo" from SSH or HTTPS Gitee remote URLs, or null if non-Gitee. */
export function parseGiteeRepoFromRemoteUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const raw = remoteUrl.trim();
  if (!raw) return null;

  // git@gitee.com:Owner/Repo.git or ssh://git@gitee.com/Owner/Repo.git
  const scpMatch = /^(?:ssh:\/\/)?git@gitee\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (scpMatch) {
    return `${scpMatch[1]}/${scpMatch[2]}`;
  }

  // https://gitee.com/Owner/Repo(.git)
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

/** Detects whether a Git remote URL belongs to GitHub or Gitee. */
export function detectGitRemoteProvider(remoteUrl: string | null | undefined): GitRemoteProvider | null {
  if (parseGiteeRepoFromRemoteUrl(remoteUrl)) return "gitee";
  if (parseGitHubRepoFromRemoteUrl(remoteUrl)) return "github";
  return null;
}

export function extractGiteeOwner(repoSlug: string | null | undefined): string | null {
  if (!repoSlug) return null;
  const slashIdx = repoSlug.indexOf("/");
  if (slashIdx <= 0) return null;
  return repoSlug.slice(0, slashIdx);
}

function extractIssueIdentFromUrlHash(rawHash: string): string | null {
  const hash = rawHash.replace(/^#/, "").trim();
  if (!hash) return null;
  const qIdx = hash.indexOf("?");
  if (qIdx >= 0) {
    const issueFromHashQuery = new URLSearchParams(hash.slice(qIdx + 1)).get("issue");
    if (issueFromHashQuery) return issueFromHashQuery;
  } else {
    const issueFromHashParams = new URLSearchParams(hash).get("issue");
    if (issueFromHashParams) return issueFromHashParams;
  }
  const hashPath = (qIdx >= 0 ? hash.slice(0, qIdx) : hash).replace(/^\/+|\/+$/g, "");
  const segments = hashPath.split("/").filter(Boolean);
  const issuesIdx = segments.indexOf("issues");
  if (issuesIdx >= 0 && segments[issuesIdx + 1] && segments[issuesIdx + 1] !== "list") {
    return segments[issuesIdx + 1]!;
  }
  return null;
}

/** Parses Gitee issue ident (#I8ABCD, I8ABCD, owner/repo#I8ABCD, or Gitee/e.gitee.com URL). */
export function parseGiteeIssueRef(
  rawRef: string,
  fallback?: { enterprise?: string | null; repo?: string | null },
): { ident: string; enterprise: string | null; repo: string | null } {
  const trimmed = rawRef.trim();
  if (!trimmed) {
    throw new MangosteenError("invalid_input", "请提供 Gitee 工作项编号或 URL", {
      messageKey: "gitee.errIssueRefRequired",
    });
  }

  const fallbackEnterprise = fallback?.enterprise ? validateGiteeEnterpriseSlug(fallback.enterprise) : null;
  const fallbackRepo = fallback?.repo ? validateGiteeRepoSlug(fallback.repo) : null;

  // #I8ABCD or I8ABCD
  const bareMatch = /^#?([A-Za-z0-9]{4,16})$/.exec(trimmed);
  if (bareMatch) {
    return {
      ident: validateGiteeIssueIdent(bareMatch[1]!),
      enterprise: fallbackEnterprise,
      repo: fallbackRepo,
    };
  }

  // owner/repo#I8ABCD
  const slugMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([A-Za-z0-9]{4,16})$/.exec(trimmed);
  if (slugMatch) {
    const repo = validateGiteeRepoSlug(slugMatch[1]!);
    return {
      ident: validateGiteeIssueIdent(slugMatch[2]!),
      enterprise: fallbackEnterprise ?? extractGiteeOwner(repo),
      repo,
    };
  }

  // URL formats:
  // - https://gitee.com/owner/repo/issues/I8ABCD
  // - https://gitee.com/enterprises/ent/issues/I8ABCD
  // - https://gitee.com/enterprises/ent/issues/list?issue=I8ABCD
  // - https://e.gitee.com/ent/issues/list?issue=I8ABCD
  // - https://e.gitee.com/ent/issues/list#?issue=I8ABCD
  // - https://e.gitee.com/ent/.../issues/I8ABCD
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    if (host === "gitee.com" || host === "e.gitee.com") {
      const issueQuery = url.searchParams.get("issue") || extractIssueIdentFromUrlHash(url.hash);
      const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (host === "e.gitee.com") {
        const enterprise = segments[0] ? validateGiteeEnterpriseSlug(segments[0]) : fallbackEnterprise;
        const issuesIdx = segments.indexOf("issues");
        const pathIdent =
          issuesIdx >= 0 && segments[issuesIdx + 1] && segments[issuesIdx + 1] !== "list"
            ? segments[issuesIdx + 1]
            : null;
        const identCandidate = issueQuery || pathIdent;
        if (identCandidate) {
          return {
            ident: validateGiteeIssueIdent(identCandidate),
            enterprise,
            repo: fallbackRepo,
          };
        }
      } else {
        if (segments[0] === "enterprises" && segments[1] && segments[2] === "issues") {
          const pathIdent = segments[3] && segments[3] !== "list" ? segments[3] : null;
          const identCandidate = issueQuery || pathIdent;
          if (identCandidate) {
            return {
              ident: validateGiteeIssueIdent(identCandidate),
              enterprise: validateGiteeEnterpriseSlug(segments[1]),
              repo: fallbackRepo,
            };
          }
        }
        if (segments[0] && segments[1] && segments[2] === "issues" && segments[3] && segments[3] !== "list") {
          const repo = validateGiteeRepoSlug(`${segments[0]}/${segments[1]}`);
          return {
            ident: validateGiteeIssueIdent(segments[3]),
            enterprise: fallbackEnterprise ?? extractGiteeOwner(repo),
            repo,
          };
        }
      }
    }
  } catch {
    // Fall through to error.
  }

  throw new MangosteenError(
    "invalid_input",
    "请输入有效的 Gitee 工作项编号（如 I8ABCD 或 #I8ABCD）或完整 Gitee 工作项 URL",
    { messageKey: "gitee.errInvalidIssueRef" },
  );
}

interface Enterprise {
  id: number;
  path: string;
}

interface Page<T> {
  total_count: number;
  data: T[];
}

interface RawState {
  id: number;
  title: string;
  color?: string;
  icon?: string;
  serial?: number;
}

interface RawProgram {
  id: number;
  name: string;
  color?: string;
}

interface RawUser {
  id?: number;
  login?: string;
  name?: string;
}

interface RawIssue {
  ident?: string;
  title?: string;
  body?: string;
  description?: string;
  issue_url?: string;
  state?: string;
  issue_state_id?: number;
  issue_state?: { id?: number; title?: string } | null;
  issue_type?: { title?: string } | null;
  program_id?: number | null;
  program?: { id?: number; name?: string } | null;
  project?: { path_with_namespace?: string; name?: string } | null;
  repository?: { full_name?: string; path_with_namespace?: string } | null;
  labels?: Array<{ name?: string }>;
  assignee?: { login?: string; name?: string } | null;
  author?: { login?: string; name?: string } | null;
  updated_at?: string;
  created_at?: string;
}

interface RawProject {
  id?: number;
  path_with_namespace?: string;
  path?: string;
  name?: string;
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

function resolveEnterpriseToken(deps?: GiteeApiDeps): string | null {
  const token = deps?.enterpriseToken !== undefined
    ? deps.enterpriseToken
    : process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
  return token?.trim() || null;
}

function requireEnterpriseToken(deps?: GiteeApiDeps): string {
  const token = resolveEnterpriseToken(deps);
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

function normalizeIssueState(raw: string | undefined): GiteeIssueItem["state"] {
  const lower = String(raw ?? "").toLowerCase();
  if (lower === "progressing") return "progressing";
  if (lower === "closed") return "closed";
  if (lower === "rejected") return "rejected";
  return "open";
}

interface GiteeTransport {
  clean(value: string, maxBytes: number): string;
  request<T>(
    path: string,
    params?: URLSearchParams,
    options?: { method?: "GET" | "POST" | "PUT"; body?: unknown },
  ): Promise<T>;
  page<T>(path: string, params: URLSearchParams): Promise<Page<T>>;
  allPages<T>(path: string): Promise<T[]>;
  resolveEnterprise(slug: string): Promise<Enterprise>;
  programs(enterprise: Enterprise): Promise<GiteeImportProgram[]>;
  projectId(enterprise: Enterprise, repo: string): Promise<number>;
}

/** Request-local transport; the enterprise token never enters URLs or client responses. */
function createTransport(token: string, deps?: GiteeApiDeps): GiteeTransport {
  function clean(value: string, maxBytes: number): string {
    return sanitizeOutput(value.split(token).join("[REDACTED]"), maxBytes).text;
  }

  async function request<T>(
    path: string,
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
      response = await (deps?.fetch ?? fetch)(`${GITEE_ENTERPRISE_API_BASE}${path}${params ? `?${params}` : ""}`, {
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
      const message = data && typeof data === "object" && "message" in data && typeof data.message === "string"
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

  async function page<T>(path: string, params: URLSearchParams): Promise<Page<T>> {
    const result = await request<Page<T>>(path, params);
    if (!result || !Array.isArray(result.data) || !isId(result.total_count, true)) throw invalidResponse();
    return result;
  }

  async function allPages<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let currentPage = 1;
    let total: number;
    do {
      const result = await page<T>(path, new URLSearchParams({
        page: String(currentPage),
        per_page: String(METADATA_PAGE_SIZE),
      }));
      items.push(...result.data);
      total = result.total_count;
      currentPage++;
    } while ((currentPage - 1) * METADATA_PAGE_SIZE < total);
    return items;
  }

  async function resolveEnterprise(slug: string): Promise<Enterprise> {
    let currentPage = 1;
    let total: number;
    do {
      const result = await page<Enterprise>("/list", new URLSearchParams({
        page: String(currentPage),
        per_page: String(METADATA_PAGE_SIZE),
      }));
      const match = result.data.find((item) => typeof item.path === "string" && item.path.toLowerCase() === slug.toLowerCase());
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

  async function programs(enterprise: Enterprise): Promise<GiteeImportProgram[]> {
    return (await allPages<RawProgram>(`/${enterprise.id}/programs`)).map((raw) => {
      if (!isId(raw.id) || typeof raw.name !== "string") throw invalidResponse();
      return {
        id: raw.id,
        name: clean(raw.name, 160),
        ...(typeof raw.color === "string" ? { color: clean(raw.color, 60) } : {}),
      };
    });
  }

  async function projectId(enterprise: Enterprise, repo: string): Promise<number> {
    const repoName = repo.split("/")[1] ?? repo;
    const result = await page<RawProject>(`/${enterprise.id}/projects`, new URLSearchParams({
      search: repoName,
      per_page: String(METADATA_PAGE_SIZE),
    }));
    const match = result.data.find((project) =>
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

  return { clean, request, page, allPages, resolveEnterprise, programs, projectId };
}

function enterpriseSlug(enterprise: string | null | undefined, repo?: string | null): string {
  const slug = enterprise ? validateGiteeEnterpriseSlug(enterprise) : extractGiteeOwner(repo ? validateGiteeRepoSlug(repo) : null);
  if (!slug) {
    throw new MangosteenError(
      "invalid_input",
      "无法确定 Gitee 企业空间，请在项目设置中配置企业空间标识",
      { messageKey: "gitee.errMissingScope" },
    );
  }
  return slug;
}

export async function listGiteeImportOptions(
  input: { enterprise: string },
  deps?: GiteeApiDeps,
): Promise<GiteeImportOptions> {
  const token = resolveEnterpriseToken(deps);
  if (!token) return { enterpriseEnabled: false, states: [], programs: [] };
  const transport = createTransport(token, deps);
  const enterprise = await transport.resolveEnterprise(validateGiteeEnterpriseSlug(input.enterprise));
  const [rawStates, programs] = await Promise.all([
    transport.allPages<RawState>(`/${enterprise.id}/issue_states`),
    transport.programs(enterprise),
  ]);
  const states = rawStates.map((raw): GiteeImportState => {
    if (!isId(raw.id) || typeof raw.title !== "string") throw invalidResponse();
    return {
      id: raw.id,
      name: transport.clean(raw.title, 60),
      ...(typeof raw.color === "string" ? { color: transport.clean(raw.color, 60) } : {}),
      ...(typeof raw.icon === "string" ? { icon: transport.clean(raw.icon, 160) } : {}),
      ...(typeof raw.serial === "number" && Number.isFinite(raw.serial) ? { serial: raw.serial } : {}),
    };
  });
  states.sort((a, b) => (a.serial ?? Number.MAX_SAFE_INTEGER) - (b.serial ?? Number.MAX_SAFE_INTEGER) || a.id - b.id);
  return { enterpriseEnabled: true, states, programs };
}

function validateIds(ids: readonly number[] | undefined, field: string, allowZero: boolean): number[] | undefined {
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids) || ids.some((id) => !isId(id, allowZero))) {
    throw new MangosteenError("invalid_input", `${field} 必须是有效的整数 ID 列表`, { field });
  }
  return [...new Set(ids)];
}

function pagination(value: number | undefined, fallback: number, field: string, max: number): number {
  const resolved = value ?? fallback;
  if (!isId(resolved) || resolved > max) {
    throw new MangosteenError("invalid_input", `${field} 必须是 1 到 ${max} 之间的整数`, { field });
  }
  return resolved;
}

export async function listGiteeIssues(
  input: {
    enterprise: string;
    filter?: GiteeIssueFilter;
    state?: "active" | "open" | "progressing" | "closed" | "all";
    search?: string;
    stateIds?: readonly number[];
    programIds?: readonly number[];
    page?: number;
    perPage?: number;
  },
  deps?: GiteeApiDeps,
): Promise<{
  account: string;
  enterprise: string;
  items: GiteeIssueItem[];
  page: number;
  perPage: number;
  totalCount: number;
  hasMore: boolean;
}> {
  const token = requireEnterpriseToken(deps);
  const slug = validateGiteeEnterpriseSlug(input.enterprise);
  const stateIds = validateIds(input.stateIds, "stateIds", false);
  const programIds = validateIds(input.programIds, "programIds", true);
  const page = pagination(input.page, 1, "page", Number.MAX_SAFE_INTEGER);
  const perPage = pagination(input.perPage, 50, "perPage", 100);
  const transport = createTransport(token, deps);
  const [enterprise, user] = await Promise.all([
    transport.resolveEnterprise(slug),
    transport.request<RawUser>("/users"),
  ]);
  if (!user || !isId(user.id) || typeof user.login !== "string" || !user.login.trim()) throw invalidResponse();
  const account = transport.clean(user.login.trim(), 160);
  // An explicitly empty selection must not accidentally become an unfiltered query.
  if (stateIds?.length === 0 || programIds?.length === 0) {
    return { account, enterprise: enterprise.path, items: [], page, perPage, totalCount: 0, hasMore: false };
  }
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage),
    // Gitee's web list groups by state and orders by priority inside each state.
    sort: "issue_state_id,priority",
    direction: "asc",
  });
  const filter = input.filter ?? "all";
  if (filter === "assigned") params.set("assignee_id", String(user.id));
  else if (filter === "created") params.set("author_id", String(user.id));
  else if (filter === "collaborator") params.set("collaborator_ids", String(user.id));
  else if (filter === "all") params.set("only_related_me", "1");
  else throw new MangosteenError("invalid_input", "无效的 Gitee 工作项角色筛选");
  const state = input.state ?? "active";
  if (state !== "all") params.set("state", state === "active" ? "open,progressing" : state);
  if (stateIds) params.set("issue_state_ids", stateIds.join(","));
  if (programIds) params.set("program_id", programIds.join(","));
  if (input.search?.trim()) params.set("search", input.search.trim());
  const result = await transport.page<RawIssue>(`/${enterprise.id}/issues`, params);
  const needsPrograms = result.data.some((raw) => isId(raw.program_id ?? raw.program?.id) && !raw.program?.name);
  const programs = needsPrograms ? await transport.programs(enterprise) : [];
  const programNames = new Map(programs.map((program) => [program.id, program.name]));
  const items = result.data.map((raw): GiteeIssueItem => {
    if (typeof raw.ident !== "string" || !/^[A-Za-z0-9]{4,16}$/.test(raw.ident)) throw invalidResponse();
    const ident = raw.ident.toUpperCase();
    const stateId = raw.issue_state_id ?? raw.issue_state?.id;
    const programId = raw.program_id ?? raw.program?.id ?? 0;
    const body = typeof raw.body === "string" ? raw.body : raw.description;
    return {
      ident,
      url: `https://e.gitee.com/${enterprise.path}/issues/list?issue=${encodeURIComponent(ident)}`,
      title: transport.clean(raw.title ?? `工作项 #${ident}`, 360).trim(),
      body: transport.clean(body ?? "", 64 * 1024).trim(),
      bodyLoaded: typeof body === "string",
      state: normalizeIssueState(raw.state),
      ...(raw.issue_state?.title ? { stateName: transport.clean(raw.issue_state.title, 60) } : {}),
      ...(isId(stateId) ? { stateId } : {}),
      ...(raw.issue_type?.title ? { issueType: transport.clean(raw.issue_type.title, 60) } : {}),
      ...(isId(programId, true) ? { programId } : {}),
      programName: raw.program?.name ? transport.clean(raw.program.name, 160) : programNames.get(programId) ?? null,
      labels: Array.isArray(raw.labels)
        ? raw.labels.flatMap((label) => typeof label.name === "string" && label.name.trim() ? [transport.clean(label.name, 160)] : [])
        : [],
      assignee: transport.clean(raw.assignee?.login ?? raw.assignee?.name ?? "", 160) || null,
      creator: transport.clean(raw.author?.login ?? raw.author?.name ?? "", 160) || null,
      repository: transport.clean(raw.repository?.full_name ?? raw.repository?.path_with_namespace ?? raw.project?.path_with_namespace ?? "", 220) || null,
      enterprise: enterprise.path,
      updatedAt: typeof raw.updated_at === "string" ? transport.clean(raw.updated_at, 100) : "",
      ...(typeof raw.created_at === "string" ? { createdAt: transport.clean(raw.created_at, 100) } : {}),
    };
  });
  return {
    account,
    enterprise: enterprise.path,
    items,
    page,
    perPage,
    totalCount: result.total_count,
    hasMore: page * perPage < result.total_count,
  };
}

function mapIssueDetail(raw: RawIssue, enterprisePath: string, transport: GiteeTransport): GiteeIssueItem {
  if (typeof raw.ident !== "string" || !/^[A-Za-z0-9]{4,16}$/.test(raw.ident)) throw invalidResponse();
  const ident = raw.ident.toUpperCase();
  const stateId = raw.issue_state_id ?? raw.issue_state?.id;
  const programId = raw.program_id ?? raw.program?.id ?? 0;
  const body = typeof raw.description === "string" ? raw.description : raw.body;
  const rawUrl = typeof raw.issue_url === "string" && /^https:\/\//.test(raw.issue_url) ? raw.issue_url : null;
  return {
    ident,
    url: rawUrl ?? `https://e.gitee.com/${enterprisePath}/issues/list?issue=${encodeURIComponent(ident)}`,
    title: transport.clean(raw.title ?? `工作项 #${ident}`, 360).trim(),
    body: transport.clean(body ?? "", 64 * 1024).trim(),
    bodyLoaded: true,
    state: normalizeIssueState(raw.state),
    ...(raw.issue_state?.title ? { stateName: transport.clean(raw.issue_state.title, 60) } : {}),
    ...(isId(stateId) ? { stateId } : {}),
    ...(raw.issue_type?.title ? { issueType: transport.clean(raw.issue_type.title, 60) } : {}),
    ...(isId(programId, true) ? { programId } : {}),
    programName: raw.program?.name ? transport.clean(raw.program.name, 160) : null,
    labels: Array.isArray(raw.labels)
      ? raw.labels.flatMap((label) => typeof label.name === "string" && label.name.trim() ? [transport.clean(label.name, 160)] : [])
      : [],
    assignee: transport.clean(raw.assignee?.login ?? raw.assignee?.name ?? "", 160) || null,
    creator: transport.clean(raw.author?.login ?? raw.author?.name ?? "", 160) || null,
    repository: transport.clean(raw.project?.path_with_namespace ?? raw.repository?.full_name ?? raw.repository?.path_with_namespace ?? "", 220) || null,
    enterprise: enterprisePath,
    updatedAt: typeof raw.updated_at === "string" ? transport.clean(raw.updated_at, 100) : "",
    ...(typeof raw.created_at === "string" ? { createdAt: transport.clean(raw.created_at, 100) } : {}),
  };
}

/** Fetches one enterprise work item by ident or URL; the description is always loaded. */
export async function viewGiteeIssue(
  input: {
    issueRef: string;
    enterprise?: string | null;
    repo?: string | null;
  },
  deps?: GiteeApiDeps,
): Promise<GiteeIssueItem> {
  const token = requireEnterpriseToken(deps);
  const parsed = parseGiteeIssueRef(input.issueRef, {
    enterprise: input.enterprise,
    repo: input.repo,
  });
  const slug = enterpriseSlug(parsed.enterprise, parsed.repo);
  const transport = createTransport(token, deps);
  const enterprise = await transport.resolveEnterprise(slug);
  const detail = await transport.request<RawIssue>(
    `/${enterprise.id}/issues/${encodeURIComponent(parsed.ident)}?qt=ident`,
  );
  return mapIssueDetail(detail, enterprise.path, transport);
}

/** Inspects local git remote and enterprise-token readiness. */
export async function inspectGiteeEnvironment(
  root: string,
  config?: ProjectGiteeConfig,
  deps?: GiteeApiDeps,
): Promise<GiteeEnvironmentStatus> {
  const base = canonicalRoot(root);
  const remoteUrl = deps?.getRemoteUrl ? await deps.getRemoteUrl(base) : await getGitRemoteUrl(base);
  const detectedRepo = parseGiteeRepoFromRemoteUrl(remoteUrl);
  const repo = config?.repo ? validateGiteeRepoSlug(config.repo) : detectedRepo;
  const enterprise = config?.enterprise
    ? validateGiteeEnterpriseSlug(config.enterprise)
    : extractGiteeOwner(repo);

  const detectedBase = deps?.resolveDefaultBaseBranch
    ? await deps.resolveDefaultBaseBranch(base)
    : await resolveDefaultBaseBranch(base);
  const defaultBaseBranch = config?.defaultBaseBranch ?? detectedBase ?? "master";

  const token = resolveEnterpriseToken(deps);
  if (!token) {
    return {
      tokenConfigured: false,
      authenticated: false,
      account: null,
      accountName: null,
      repo,
      enterprise,
      remoteUrl,
      defaultBaseBranch,
      ready: false,
      reason: "尚未配置 Gitee 企业访问令牌，请在启动 Mangosteen 的环境中设置 GITEE_ENT_MCP_ACCESS_TOKEN",
      reasonCode: "token_missing",
      reasonDetail: null,
      httpStatus: null,
    };
  }

  let authenticated = false;
  let account: string | null = null;
  let accountName: string | null = null;
  let authReason: string | null = null;
  let authReasonCode: GiteeStatusReasonCode | null = null;
  let authReasonDetail: string | null = null;
  let authHttpStatus: number | null = null;
  if (!enterprise) {
    authReason = "尚未配置 Gitee 企业空间标识，请在项目设置中填写";
    authReasonCode = "repo_missing";
  } else {
    try {
      const transport = createTransport(token, deps);
      const [user] = await Promise.all([
        transport.request<RawUser>("/users"),
        transport.resolveEnterprise(enterprise),
      ]);
      if (user && typeof user.login === "string" && user.login.trim()) {
        authenticated = true;
        account = user.login.trim();
        accountName = typeof user.name === "string" && user.name.trim() ? user.name.trim() : account;
      } else {
        authReason = "Gitee 企业访问令牌验证未返回有效账号信息";
        authReasonCode = "auth_invalid_response";
      }
    } catch (err) {
      authenticated = false;
      if (err instanceof MangosteenError && err.details?.upstreamErrorCode === "gitee_enterprise_http_error") {
        authReasonCode = "auth_failed";
        const status = err.details.upstreamStatus ?? err.details.httpStatus;
        authHttpStatus = typeof status === "number" ? status : null;
        authReasonDetail = typeof err.details.upstreamDetail === "string" ? err.details.upstreamDetail : null;
        authReason = err.message;
      } else if (err instanceof MangosteenError && err.details?.upstreamErrorCode === "gitee_enterprise_network_error") {
        authReasonCode = "network_failed";
        authReasonDetail = typeof err.details.upstreamDetail === "string" ? err.details.upstreamDetail : null;
        authReason = err.message;
      } else {
        authReasonCode = "auth_failed";
        authReasonDetail = err instanceof Error ? err.message : null;
        authReason = authReasonDetail ?? "Gitee 企业访问令牌无效或已过期";
      }
    }
  }

  let reason: string | null = null;
  let reasonCode: GiteeStatusReasonCode | null = null;
  let reasonDetail: string | null = null;
  let httpStatus: number | null = null;
  if (!authenticated) {
    reason = authReason ?? "Gitee 企业访问令牌无效或连接失败";
    reasonCode = authReasonCode ?? "auth_failed";
    reasonDetail = authReasonDetail;
    httpStatus = authHttpStatus;
  } else if (!repo) {
    reason = "当前项目尚未配置 Gitee 仓库（未检测到 gitee.com origin 远端，可在项目设置中手动指定 owner/repo）";
    reasonCode = "repo_missing";
  }

  return {
    tokenConfigured: true,
    authenticated,
    account,
    accountName,
    repo,
    enterprise,
    remoteUrl,
    defaultBaseBranch,
    ready: authenticated && Boolean(repo),
    reason,
    reasonCode,
    reasonDetail,
    httpStatus,
  };
}

/** Maps Gitee readiness diagnostics into structured error details preserving upstream HTTP status & detail. */
export function buildGiteeReasonMessageDetails(
  status: Pick<
    GiteeEnvironmentStatus,
    "tokenConfigured" | "authenticated" | "repo" | "reasonCode" | "reasonDetail" | "httpStatus"
  >,
): { messageKey: string; messageParams?: Record<string, string | number> } {
  if (status.reasonCode === "token_missing" || !status.tokenConfigured) {
    return { messageKey: "gitee.reasonTokenMissing" };
  }
  if (status.reasonCode === "auth_invalid_response") {
    return { messageKey: "gitee.reasonAuthInvalid" };
  }
  if (status.reasonCode === "network_failed") {
    const detail = status.reasonDetail?.trim();
    return detail
      ? { messageKey: "gitee.reasonNetworkFailedWithDetail", messageParams: { detail } }
      : { messageKey: "gitee.reasonNetworkFailed" };
  }
  if (status.reasonCode === "auth_failed" || !status.authenticated) {
    const detail = status.reasonDetail?.trim();
    if (typeof status.httpStatus === "number" && detail) {
      return {
        messageKey: "gitee.reasonAuthHttpFailedWithDetail",
        messageParams: { status: status.httpStatus, detail },
      };
    }
    if (detail) {
      return { messageKey: "gitee.reasonAuthFailedWithDetail", messageParams: { detail } };
    }
    return { messageKey: "gitee.reasonAuthFailed" };
  }
  if (status.reasonCode === "repo_missing" || !status.repo) {
    return { messageKey: "gitee.reasonRepoMissing" };
  }
  return { messageKey: "gitee.statusNotReady" };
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
  const headBranch = typeof raw.source_branch === "string"
    ? raw.source_branch
    : (raw.source_branch?.branch ?? "");
  const baseBranch = typeof raw.target_branch === "string"
    ? raw.target_branch
    : (raw.target_branch?.branch ?? "master");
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
  transport: GiteeTransport,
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

/** Finds an open PR for the delivery branch; the enterprise API has no branch filter. */
export async function findOpenGiteePrForBranch(
  input: { repo: string; enterprise?: string | null; headBranch: string; baseBranch?: string },
  deps?: GiteeApiDeps,
): Promise<RemotePrLink | null> {
  const repo = validateGiteeRepoSlug(input.repo);
  const headBranch = validateGitBranchName(input.headBranch);
  const baseBranch = input.baseBranch ? validateGitBranchName(input.baseBranch) : undefined;
  try {
    const token = requireEnterpriseToken(deps);
    const transport = createTransport(token, deps);
    const enterprise = await transport.resolveEnterprise(enterpriseSlug(input.enterprise, repo));
    const projectId = await transport.projectId(enterprise, repo);
    const { items } = await listPullRequests(transport, enterprise.id, projectId, "opened");
    const matched = items.find((item) => {
      if (!isId(item.id) || !isId(item.iid)) return false;
      const head = typeof item.source_branch === "string" ? item.source_branch : item.source_branch?.branch;
      const base = typeof item.target_branch === "string" ? item.target_branch : item.target_branch?.branch;
      return head === headBranch && (!baseBranch || base === baseBranch);
    });
    return matched ? mapPr(matched, repo) : null;
  } catch (err) {
    if (err instanceof MangosteenError && err.code === "invalid_input") throw err;
    return null;
  }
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
  });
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
