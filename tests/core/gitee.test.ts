import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import {
  createOrUpdateGiteePr,
  detectGitRemoteProvider,
  findOpenGiteePrForBranch,
  inspectGiteeEnvironment,
  listGiteeImportOptions,
  listGiteeIssues,
  parseGiteeIssueRef,
  parseGiteeRepoFromRemoteUrl,
  viewGiteeIssue,
  viewGiteePr,
  type GiteeApiDeps,
} from "../../src/core/gitee.ts";

const ENTERPRISE_TOKEN = "enterprise-secret-value";
const LEGACY_PRIVATE_TOKEN = "private-secret-value";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-gitee-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

type MockCall = { method: string; url: URL; body?: Record<string, unknown> };

function mockEnterprise(
  respond: (url: URL, method: string, body: Record<string, unknown> | undefined) => Response | undefined,
  options: {
    enterpriseListPage?: (url: URL) => Response;
    user?: unknown;
    token?: string;
  } = {},
) {
  const token = options.token ?? ENTERPRISE_TOKEN;
  const calls: MockCall[] = [];
  const fetch: NonNullable<GiteeApiDeps["fetch"]> = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.trim()
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const parsed = new URL(url);
    calls.push({ method, url: parsed, body });

    expect(url.startsWith("https://api.gitee.com/enterprises/")).toBe(true);
    expect(url).not.toContain(token);
    expect(url).not.toContain(LEGACY_PRIVATE_TOKEN);
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(headers.get("User-Agent")).toBe("mcp-gitee-ent mangosteen");

    const response = respond(parsed, method, body);
    if (response) return response;
    if (parsed.pathname === "/enterprises/list") {
      return options.enterpriseListPage?.(parsed) ??
        json({
          total_count: 2,
          data: [{ id: 456, name: "Mangosteen", path: "mangosteen" }, { id: 456, path: "openstring" }],
        });
    }
    if (parsed.pathname === "/enterprises/users") {
      return json(options.user ?? { id: 789, login: "mcp-owner", name: "MCP Owner" });
    }
    throw new Error(`Unexpected request: ${method} ${parsed.pathname}`);
  };
  return { calls, deps: { fetch, enterpriseToken: token } satisfies GiteeApiDeps };
}

function rawIssue(overrides: Record<string, unknown> = {}) {
  return {
    ident: "IABC12",
    title: "Enterprise work item",
    state: "progressing",
    issue_state_id: 12,
    issue_state: { id: 12, title: "In progress" },
    issue_type: { title: "Task" },
    program_id: null,
    author: { login: "creator" },
    updated_at: "2026-11-18T08:00:00Z",
    ...overrides,
  };
}

describe("Gitee remote and work item reference parsing", () => {
  test("parses SSH/HTTPS remotes, detects provider, and parses issue references", () => {
    expect(parseGiteeRepoFromRemoteUrl("git@gitee.com:openstring/deepmdt-frontend-pc.git")).toBe(
      "openstring/deepmdt-frontend-pc",
    );
    expect(parseGiteeRepoFromRemoteUrl("ssh://git@gitee.com/openstring/deepmdt-frontend-pc.git")).toBe(
      "openstring/deepmdt-frontend-pc",
    );
    expect(parseGiteeRepoFromRemoteUrl("https://gitee.com/openstring/deepmdt-frontend-pc")).toBe(
      "openstring/deepmdt-frontend-pc",
    );
    expect(parseGiteeRepoFromRemoteUrl("git@github.com:Jackie733/mangosteen.git")).toBeNull();

    expect(detectGitRemoteProvider("git@gitee.com:openstring/deepmdt-frontend-pc.git")).toBe("gitee");
    expect(detectGitRemoteProvider("git@github.com:Jackie733/mangosteen.git")).toBe("github");
    expect(detectGitRemoteProvider("https://example.com/foo/bar.git")).toBeNull();

    expect(parseGiteeIssueRef("#I8ABCD", { enterprise: "openstring" })).toEqual({
      ident: "I8ABCD",
      enterprise: "openstring",
      repo: null,
    });
    expect(parseGiteeIssueRef("#i8abcd", { enterprise: "openstring" })).toEqual({
      ident: "I8ABCD",
      enterprise: "openstring",
      repo: null,
    });
    expect(parseGiteeIssueRef("https://e.gitee.com/openstring/issues/list?issue=I8XYZ9")).toEqual({
      ident: "I8XYZ9",
      enterprise: "openstring",
      repo: null,
    });
    expect(parseGiteeIssueRef("https://e.gitee.com/openstring/issues/list#?issue=i8hash")).toEqual({
      ident: "I8HASH",
      enterprise: "openstring",
      repo: null,
    });
    expect(parseGiteeIssueRef("https://gitee.com/enterprises/openstring/issues/list?issue=i8list")).toEqual({
      ident: "I8LIST",
      enterprise: "openstring",
      repo: null,
    });
    expect(parseGiteeIssueRef("https://gitee.com/openstring/deepmdt-frontend-pc/issues/I8REPO1")).toEqual({
      ident: "I8REPO1",
      enterprise: "openstring",
      repo: "openstring/deepmdt-frontend-pc",
    });
  });
});

describe("Gitee enterprise import options", () => {
  test("loads every enterprise, state and project page independently of work items", async () => {
    const states = Array.from({ length: 205 }, (_, index) => ({
      id: index + 1,
      title: `State ${index + 1}`,
      serial: 205 - index,
      color: "#123456",
      icon: "circle",
    }));
    const programs = Array.from({ length: 202 }, (_, index) => ({ id: index + 1, name: `Project ${index + 1}` }));
    const { calls, deps } = mockEnterprise(
      (url) => {
        const page = Number(url.searchParams.get("page"));
        expect(url.searchParams.get("per_page")).toBe("100");
        if (url.pathname === "/enterprises/456/issue_states") {
          return json({ total_count: states.length, data: states.slice((page - 1) * 100, page * 100) });
        }
        if (url.pathname === "/enterprises/456/programs") {
          return json({ total_count: programs.length, data: programs.slice((page - 1) * 100, page * 100) });
        }
        return undefined;
      },
      {
        enterpriseListPage: (url) =>
          Number(url.searchParams.get("page")) === 1
            ? json({
                total_count: 101,
                data: Array.from({ length: 100 }, (_, index) => ({ id: index + 1, path: `other-${index}` })),
              })
            : json({ total_count: 101, data: [{ id: 456, path: "mangosteen" }] }),
      },
    );

    const options = await listGiteeImportOptions({ enterprise: "mangosteen" }, deps);
    expect(options.enterpriseEnabled).toBe(true);
    expect(options.states.map((state) => state.id)).toEqual(states.map((state) => state.id).reverse());
    expect(options.states[0]).toEqual({
      id: 205,
      name: "State 205",
      serial: 1,
      color: "#123456",
      icon: "circle",
    });
    expect(options.programs.map((program) => program.name)).toEqual(programs.map((program) => program.name));
    expect(
      calls.filter((call) => call.url.pathname === "/enterprises/list").map((call) => call.url.searchParams.get("page")),
    ).toEqual(["1", "2"]);
    expect(calls.some((call) => call.url.pathname.endsWith("/issues") || call.url.pathname.endsWith("/users"))).toBe(false);
  });

  test("keeps zero-result metadata and sorts serial ties deterministically across pages", async () => {
    const { calls, deps } = mockEnterprise((url) => {
      if (url.pathname.endsWith("/issue_states")) {
        return Number(url.searchParams.get("page")) === 1
          ? json({ total_count: 101, data: [] })
          : json({
              total_count: 101,
              data: [
                { id: 9, title: "Unused", serial: 2 },
                { id: 2, title: "Also unused", serial: 2 },
                { id: 1, title: "Unordered" },
              ],
            });
      }
      if (url.pathname.endsWith("/programs")) return json({ total_count: 0, data: [] });
      return undefined;
    });

    const result = await listGiteeImportOptions({ enterprise: "mangosteen" }, deps);
    expect(result.states.map((state) => state.id)).toEqual([2, 9, 1]);
    expect(result.programs).toEqual([]);
    expect(
      calls.some((call) => call.url.pathname.endsWith("/issue_states") && call.url.searchParams.get("page") === "2"),
    ).toBe(true);
  });

  test("disables enterprise options without a token and never falls back to process credentials", async () => {
    const original = process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
    try {
      process.env.GITEE_ENT_MCP_ACCESS_TOKEN = ENTERPRISE_TOKEN;
      for (const enterpriseToken of [null, ""]) {
        const fetch: NonNullable<GiteeApiDeps["fetch"]> = async () => {
          throw new Error("No request allowed without an explicit token");
        };
        expect(await listGiteeImportOptions({ enterprise: "mangosteen" }, { enterpriseToken, fetch })).toEqual({
          enterpriseEnabled: false,
          states: [],
          programs: [],
        });
      }
    } finally {
      if (original === undefined) delete process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
      else process.env.GITEE_ENT_MCP_ACCESS_TOKEN = original;
    }
  });
});

describe("Gitee enterprise issue pages", () => {
  test("uses the MCP identity for collaborator-only queries and combines server-side filter IDs", async () => {
    const { calls, deps } = mockEnterprise((url) => {
      if (url.pathname === "/enterprises/456/issues") return json({ total_count: 36, data: [rawIssue()] });
      return undefined;
    });

    const result = await listGiteeIssues(
      {
        enterprise: "mangosteen",
        filter: "collaborator",
        state: "all",
        search: "  search text  ",
        stateIds: [12, 15, 12],
        programIds: [0, 42],
        page: 2,
        perPage: 10,
      },
      deps,
    );
    const issueUrl = calls.find((call) => call.url.pathname.endsWith("/issues"))!.url;
    expect(Object.fromEntries(issueUrl.searchParams)).toEqual({
      page: "2",
      per_page: "10",
      sort: "issue_state_id,priority",
      direction: "asc",
      collaborator_ids: "789",
      issue_state_ids: "12,15",
      program_id: "0,42",
      search: "search text",
    });
    expect(result).toMatchObject({
      account: "mcp-owner",
      enterprise: "mangosteen",
      page: 2,
      perPage: 10,
      totalCount: 36,
      hasMore: true,
    });
    expect(result.items[0]).toMatchObject({
      ident: "IABC12",
      url: "https://e.gitee.com/mangosteen/issues/list?issue=IABC12",
      body: "",
      bodyLoaded: false,
      stateId: 12,
      programId: 0,
      programName: null,
      repository: null,
      creator: "creator",
    });
    expect(calls.some((call) => call.url.pathname.endsWith("/issue_states") || call.url.pathname.endsWith("/programs")))
      .toBe(false);
  });

  test.each([
    ["all", "only_related_me", "1"],
    ["assigned", "assignee_id", "789"],
    ["created", "author_id", "789"],
    ["collaborator", "collaborator_ids", "789"],
  ] as const)("maps %s role without implicit assignee or author restrictions", async (filter, key, value) => {
    const { calls, deps } = mockEnterprise((url) =>
      url.pathname.endsWith("/issues") ? json({ total_count: 0, data: [] }) : undefined,
    );
    await listGiteeIssues({ enterprise: "mangosteen", filter }, deps);

    const params = calls.find((call) => call.url.pathname.endsWith("/issues"))!.url.searchParams;
    expect(params.get(key)).toBe(value);
    for (const other of ["only_related_me", "assignee_id", "author_id", "collaborator_ids"]) {
      if (other !== key) expect(params.has(other)).toBe(false);
    }
    expect(params.get("state")).toBe("open,progressing");
  });

  test("maps active, explicit, and unfiltered states to enterprise state parameters", async () => {
    const checks: Array<[Parameters<typeof listGiteeIssues>[0]["state"], string | null]> = [
      [undefined, "open,progressing"],
      ["active", "open,progressing"],
      ["progressing", "progressing"],
      ["closed", "closed"],
      ["all", null],
    ];
    for (const [state, expected] of checks) {
      const { calls, deps } = mockEnterprise((url) =>
        url.pathname.endsWith("/issues") ? json({ total_count: 0, data: [] }) : undefined,
      );
      await listGiteeIssues({ enterprise: "mangosteen", state }, deps);
      const params = calls.find((call) => call.url.pathname.endsWith("/issues"))!.url.searchParams;
      expect(params.get("state")).toBe(expected);
    }
  });

  test("uses raw page offsets rather than mapped item count for sparse and empty pages", async () => {
    const { deps } = mockEnterprise((url) => {
      if (!url.pathname.endsWith("/issues")) return undefined;
      const page = Number(url.searchParams.get("page"));
      return json({ total_count: 21, data: page === 1 ? [rawIssue()] : [] });
    });
    const first = await listGiteeIssues({ enterprise: "mangosteen", page: 1, perPage: 10 }, deps);
    const sparse = await listGiteeIssues({ enterprise: "mangosteen", page: 2, perPage: 10 }, deps);
    const last = await listGiteeIssues({ enterprise: "mangosteen", page: 3, perPage: 10 }, deps);
    expect(first.hasMore).toBe(true);
    expect(sparse.items).toEqual([]);
    expect(sparse.hasMore).toBe(true);
    expect(last.hasMore).toBe(false);
    expect(last.totalCount).toBe(21);
  });

  test("maps program names from complete metadata without substituting Git repositories", async () => {
    const { calls, deps } = mockEnterprise((url) => {
      if (url.pathname.endsWith("/issues")) {
        return json({
          total_count: 2,
          data: [
            rawIssue({ program_id: 101, body: "Full body", repository: { full_name: "owner/repository" } }),
            rawIssue({ ident: "IABC13", program_id: 101 }),
          ],
        });
      }
      if (url.pathname.endsWith("/programs")) {
        return Number(url.searchParams.get("page")) === 1
          ? json({
              total_count: 101,
              data: Array.from({ length: 100 }, (_, index) => ({ id: index + 1, name: `Project ${index + 1}` })),
            })
          : json({ total_count: 101, data: [{ id: 101, name: "Business project" }] });
      }
      return undefined;
    });

    const result = await listGiteeIssues({ enterprise: "mangosteen" }, deps);
    expect(result.items[0]).toMatchObject({
      programId: 101,
      programName: "Business project",
      repository: "owner/repository",
      bodyLoaded: true,
      body: "Full body",
    });
    expect(result.items[1]).toMatchObject({ programName: "Business project", repository: null, bodyLoaded: false });
    expect(calls.some((call) => call.url.pathname.endsWith("/issue_states"))).toBe(false);
  });

  test.each([
    { stateIds: [-1] },
    { stateIds: [0] },
    { stateIds: [1.5] },
    { programIds: [-1] },
    { programIds: [NaN] },
    { page: 0 },
    { page: 1.5 },
    { perPage: 101 },
  ])("rejects invalid IDs and pagination before querying", async (filters) => {
    const { calls, deps } = mockEnterprise(() => undefined);
    await expect(listGiteeIssues({ enterprise: "mangosteen", ...filters }, deps)).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(calls).toEqual([]);
  });

  test("does not broaden an explicitly empty selection", async () => {
    const { calls, deps } = mockEnterprise(() => undefined);
    const result = await listGiteeIssues({ enterprise: "mangosteen", stateIds: [] }, deps);
    expect(result).toMatchObject({ items: [], totalCount: 0, hasMore: false });
    expect(calls.some((call) => call.url.pathname.endsWith("/issues"))).toBe(false);
  });
});

describe("Gitee enterprise work item detail", () => {
  test("loads the description by ident and marks the body as loaded", async () => {
    const { calls, deps } = mockEnterprise((url) => {
      if (url.pathname === "/enterprises/456/issues/I8ENT2") {
        return json({
          ident: "I8ENT2",
          title: "表格导出 CSV 支持中文表头",
          description: "企业工作项详细说明",
          state: "open",
          issue_state: { id: 12, title: "待办" },
          issue_type: { title: "任务" },
          program: { id: 31, name: "DeepMDT 3.0" },
          updated_at: "2026-11-18T09:00:00+08:00",
        });
      }
      return undefined;
    });

    const issue = await viewGiteeIssue(
      { issueRef: "#I8ENT2", enterprise: "openstring" },
      deps,
    );
    expect(issue).toMatchObject({
      ident: "I8ENT2",
      title: "表格导出 CSV 支持中文表头",
      body: "企业工作项详细说明",
      bodyLoaded: true,
      state: "open",
      stateName: "待办",
      issueType: "任务",
      programId: 31,
      programName: "DeepMDT 3.0",
      url: "https://e.gitee.com/openstring/issues/list?issue=I8ENT2",
    });
    const detailCall = calls.find((call) => call.url.pathname.endsWith("/issues/I8ENT2"))!;
    expect(detailCall.method).toBe("GET");
    expect(detailCall.url.searchParams.get("qt")).toBe("ident");
  });

  test("derives the enterprise from a repository issue URL and preserves an issue_url", async () => {
    const { calls, deps } = mockEnterprise((url) => {
      if (url.pathname === "/enterprises/456/issues/I8REPO1") {
        return json({
          ident: "I8REPO1",
          title: "Repository issue",
          body: "Body from list-style payload",
          issue_url: "https://gitee.com/openstring/repo/issues/I8REPO1",
          state: "closed",
          updated_at: "2026-11-18T09:00:00+08:00",
        });
      }
      return undefined;
    });

    const issue = await viewGiteeIssue(
      { issueRef: "https://gitee.com/openstring/repo/issues/I8REPO1" },
      deps,
    );
    expect(issue.body).toBe("Body from list-style payload");
    expect(issue.bodyLoaded).toBe(true);
    expect(issue.state).toBe("closed");
    expect(issue.url).toBe("https://gitee.com/openstring/repo/issues/I8REPO1");
    expect(calls[0]!.url.pathname).toBe("/enterprises/list");
  });
});

describe("Gitee enterprise environment status", () => {
  const baseDeps = (fetch?: GiteeApiDeps["fetch"]): GiteeApiDeps => ({
    enterpriseToken: ENTERPRISE_TOKEN,
    fetch,
    getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
    resolveDefaultBaseBranch: async () => "master",
  });

  test("reports token_missing without querying upstream", async () => {
    const { calls, deps } = mockEnterprise(() => undefined);
    const status = await inspectGiteeEnvironment(
      tempDir(),
      undefined,
      { ...baseDeps(), fetch: deps.fetch, enterpriseToken: null },
    );
    expect(status).toMatchObject({
      tokenConfigured: false,
      authenticated: false,
      ready: false,
      reasonCode: "token_missing",
      repo: "openstring/deepmdt-frontend-pc",
      enterprise: "openstring",
      defaultBaseBranch: "master",
    });
    expect(calls).toEqual([]);
  });

  test("reports ready with the MCP account for a configured repository", async () => {
    const { deps } = mockEnterprise(() => undefined);
    const status = await inspectGiteeEnvironment(tempDir(), undefined, { ...baseDeps(), fetch: deps.fetch });
    expect(status).toMatchObject({
      tokenConfigured: true,
      authenticated: true,
      account: "mcp-owner",
      accountName: "MCP Owner",
      repo: "openstring/deepmdt-frontend-pc",
      enterprise: "openstring",
      ready: true,
      reason: null,
    });
  });

  test("reports auth_failed with the upstream status and a redacted detail", async () => {
    const { deps } = mockEnterprise((url) =>
      url.pathname === "/enterprises/list"
        ? json({ message: `Denied Bearer ${ENTERPRISE_TOKEN}; private=${LEGACY_PRIVATE_TOKEN}` }, 401)
        : undefined,
    );
    const status = await inspectGiteeEnvironment(tempDir(), undefined, { ...baseDeps(), fetch: deps.fetch });
    expect(status).toMatchObject({
      tokenConfigured: true,
      authenticated: false,
      ready: false,
      reasonCode: "auth_failed",
      httpStatus: 401,
    });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(ENTERPRISE_TOKEN);
    expect(status.reasonDetail).toContain("[REDACTED]");
  });

  test("reports repo_missing after authenticating when no Gitee remote is configured", async () => {
    const { deps } = mockEnterprise(() => undefined);
    const status = await inspectGiteeEnvironment(tempDir(), undefined, {
      ...baseDeps(),
      fetch: deps.fetch,
      getRemoteUrl: async () => null,
    });
    expect(status).toMatchObject({
      tokenConfigured: true,
      authenticated: false,
      ready: false,
      reasonCode: "repo_missing",
      repo: null,
      enterprise: null,
    });
  });

  test("redacts credentials echoed by network errors and successful payloads", async () => {
    const { deps } = mockEnterprise((url) => {
      if (url.pathname.endsWith("/issues")) {
        return json({ total_count: 1, data: [rawIssue({ title: ENTERPRISE_TOKEN, body: `prefix ${ENTERPRISE_TOKEN}` })] });
      }
      return undefined;
    });
    const result = await listGiteeIssues({ enterprise: "mangosteen" }, deps);
    expect(result.items[0]?.title).toBe("[REDACTED]");
    expect(result.items[0]?.body).toBe("prefix [REDACTED]");

    try {
      await listGiteeImportOptions(
        { enterprise: "mangosteen" },
        {
          enterpriseToken: ENTERPRISE_TOKEN,
          fetch: async () => {
            throw new Error(`Network failed ${ENTERPRISE_TOKEN} ${LEGACY_PRIVATE_TOKEN}`);
          },
        },
      );
      throw new Error("Expected network error");
    } catch (error) {
      expect(error).toBeInstanceOf(MangosteenError);
      const serialized = JSON.stringify((error as MangosteenError).toJSON());
      expect(serialized).not.toContain(ENTERPRISE_TOKEN);
      expect((error as MangosteenError).details?.upstreamErrorCode).toBe("gitee_enterprise_network_error");
    }
  });

  test("fails when the configured enterprise is not accessible instead of guessing an ID", async () => {
    const { calls, deps } = mockEnterprise(() => undefined, {
      enterpriseListPage: () => json({ total_count: 1, data: [{ id: 1, path: "different" }] }),
    });
    await expect(listGiteeImportOptions({ enterprise: "mangosteen" }, deps)).rejects.toMatchObject({
      code: "not_found",
      details: { upstreamErrorCode: "gitee_enterprise_not_accessible" },
    });
    expect(calls.map((call) => call.url.pathname)).toEqual(["/enterprises/list"]);
  });

  test("requires the MCP user ID and never substitutes the enterprise ID", async () => {
    const { calls, deps } = mockEnterprise(() => undefined, { user: { login: "mcp-owner" } });
    await expect(
      listGiteeIssues({ enterprise: "mangosteen", filter: "collaborator" }, deps),
    ).rejects.toMatchObject({ details: { upstreamErrorCode: "gitee_enterprise_invalid_response" } });
    expect(calls.some((call) => call.url.pathname.endsWith("/issues"))).toBe(false);
  });

  test("propagates issue authorization failures with redaction and no v5 fallback", async () => {
    const { calls, deps } = mockEnterprise((url) =>
      url.pathname.endsWith("/issues")
        ? json({ message: `Forbidden ${ENTERPRISE_TOKEN}` }, 403)
        : undefined,
    );
    try {
      await listGiteeIssues({ enterprise: "mangosteen", filter: "collaborator" }, deps);
      throw new Error("Expected authorization error");
    } catch (error) {
      expect(error).toBeInstanceOf(MangosteenError);
      expect((error as MangosteenError).details).toMatchObject({
        httpStatus: 403,
        upstreamErrorCode: "gitee_enterprise_http_error",
      });
      expect(JSON.stringify((error as MangosteenError).toJSON())).not.toContain(ENTERPRISE_TOKEN);
    }
    expect(
      calls.some(
        (call) => call.url.pathname.endsWith("/programs") || call.url.pathname.includes("/api/v5/"),
      ),
    ).toBe(false);
  });
});

describe("Gitee enterprise pull requests", () => {
  type StoredPr = {
    id: number;
    iid: number;
    title: string;
    body?: string;
    state: string;
    source_branch: string;
    target_branch: string;
    merged_at?: string | null;
  };

  function createPrMock(initial: StoredPr[] = []) {
    const calls: MockCall[] = [];
    const prs = new Map<number, StoredPr>(initial.map((pr) => [pr.id, pr]));
    let nextIid = 12;
    let nextId = 1000;
    const fetch: NonNullable<GiteeApiDeps["fetch"]> = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body.trim()
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const parsed = new URL(url);
      calls.push({ method, url: parsed, body });
      expect(url.startsWith("https://api.gitee.com/enterprises/")).toBe(true);
      expect(url).not.toContain(ENTERPRISE_TOKEN);
      expect(url).not.toContain(LEGACY_PRIVATE_TOKEN);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${ENTERPRISE_TOKEN}`);

      const p = parsed.pathname;
      if (p === "/enterprises/list") {
        return json({ total_count: 1, data: [{ id: 456, path: "openstring" }] });
      }
      if (p === "/enterprises/456/projects") {
        expect(parsed.searchParams.get("search")).toBe("deepmdt-frontend-pc");
        return json({
          total_count: 1,
          data: [{ id: 1, path_with_namespace: "openstring/deepmdt-frontend-pc" }],
        });
      }
      if (p === "/enterprises/456/projects/1/pull_requests") {
        const state = parsed.searchParams.get("state");
        if (method === "POST") {
          const iid = nextIid++;
          const id = nextId++;
          const pr: StoredPr = {
            id,
            iid,
            title: String(body?.title ?? ""),
            body: String(body?.body ?? ""),
            state: "opened",
            source_branch: String(body?.source_branch ?? ""),
            target_branch: String(body?.target_branch ?? ""),
            merged_at: null,
          };
          prs.set(id, pr);
          return json([pr], 201);
        }
        const items = [...prs.values()].filter((pr) => !state || pr.state === state);
        return json({ total_count: items.length, data: items });
      }
      const detailMatch = /^\/enterprises\/456\/projects\/1\/pull_requests\/(\d+)$/.exec(p);
      if (detailMatch) {
        const pr = prs.get(Number(detailMatch[1]));
        if (!pr) return json({ message: "Not Found" }, 404);
        if (method === "PUT") {
          pr.title = String(body?.title ?? pr.title);
          pr.body = String(body?.body ?? pr.body);
        }
        return json(pr);
      }
      throw new Error(`Unexpected request: ${method} ${p}`);
    };
    return { calls, deps: { fetch, enterpriseToken: ENTERPRISE_TOKEN } satisfies GiteeApiDeps, prs };
  }

  test("finds an opened PR for the branch using project mapping", async () => {
    const { calls, deps } = createPrMock([
      {
        id: 900,
        iid: 99,
        title: "Unrelated PR",
        state: "opened",
        source_branch: "feat/other",
        target_branch: "master",
      },
      {
        id: 901,
        iid: 100,
        title: "Target PR",
        state: "opened",
        source_branch: "feat/target",
        target_branch: "release",
      },
    ]);

    const wrongBase = await findOpenGiteePrForBranch(
      { repo: "openstring/deepmdt-frontend-pc", headBranch: "feat/target", baseBranch: "master" },
      deps,
    );
    expect(wrongBase).toBeNull();

    const matched = await findOpenGiteePrForBranch(
      { repo: "openstring/deepmdt-frontend-pc", headBranch: "feat/target", baseBranch: "release" },
      deps,
    );
    expect(matched).toMatchObject({
      number: 100,
      providerId: 901,
      url: "https://gitee.com/openstring/deepmdt-frontend-pc/pulls/100",
      headBranch: "feat/target",
      baseBranch: "release",
      state: "open",
    });
    expect(calls.find((call) => call.url.pathname.endsWith("/pull_requests"))!.url.searchParams.get("state"))
      .toBe("opened");
  });

  test("creates a PR with the enterprise payload and accepts an array response", async () => {
    const { calls, deps, prs } = createPrMock();
    const created = await createOrUpdateGiteePr(
      {
        repo: "openstring/deepmdt-frontend-pc",
        headBranch: "feat/req-001",
        baseBranch: "master",
        title: "REQ-001: 表格导出 CSV",
        body: "Closes #I8ENT2",
      },
      deps,
    );
    expect(created).toMatchObject({
      created: true,
      number: 12,
      providerId: 1000,
      url: "https://gitee.com/openstring/deepmdt-frontend-pc/pulls/12",
      title: "REQ-001: 表格导出 CSV",
      headBranch: "feat/req-001",
      baseBranch: "master",
      state: "open",
      mergeCommit: null,
    });
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.body).toEqual({
      source_branch: "feat/req-001",
      target_branch: "master",
      title: "REQ-001: 表格导出 CSV",
      body: "Closes #I8ENT2",
      prune_branch: 0,
    });
    expect(prs.get(1000)?.body).toBe("Closes #I8ENT2");
  });

  test("updates an existing open PR instead of creating a duplicate", async () => {
    const { calls, deps, prs } = createPrMock([
      {
        id: 1000,
        iid: 12,
        title: "Old title",
        body: "Old body",
        state: "opened",
        source_branch: "feat/req-001",
        target_branch: "master",
      },
    ]);
    const updated = await createOrUpdateGiteePr(
      {
        repo: "openstring/deepmdt-frontend-pc",
        headBranch: "feat/req-001",
        baseBranch: "master",
        title: "REQ-001: 表格导出 CSV (v2)",
        body: "Closes #I8ENT2\nUpdated body",
      },
      deps,
    );
    expect(updated).toMatchObject({ created: false, number: 12, providerId: 1000 });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.body).toEqual({ title: "REQ-001: 表格导出 CSV (v2)", body: "Closes #I8ENT2\nUpdated body" });
    expect(prs.get(1000)).toMatchObject({
      title: "REQ-001: 表格导出 CSV (v2)",
      body: "Closes #I8ENT2\nUpdated body",
    });
  });

  test("views a PR by provider id, otherwise by scanning the list", async () => {
    const { calls, deps } = createPrMock([
      {
        id: 700,
        iid: 7,
        title: "Merged PR",
        body: "body",
        state: "merged",
        source_branch: "feat/req-001",
        target_branch: "master",
        merged_at: "2026-11-18T10:00:00+08:00",
      },
    ]);

    const byProvider = await viewGiteePr(
      { repo: "openstring/deepmdt-frontend-pc", prNumber: 7, providerId: 700 },
      deps,
    );
    expect(byProvider).toMatchObject({
      number: 7,
      providerId: 700,
      state: "merged",
      mergedAt: Date.parse("2026-11-18T10:00:00+08:00"),
      mergeCommit: null,
    });
    expect(calls.find((call) => call.url.pathname.endsWith("/pull_requests/700"))).toBeDefined();

    const byScan = await viewGiteePr({ repo: "openstring/deepmdt-frontend-pc", prNumber: 7 }, deps);
    expect(byScan.number).toBe(7);
    expect(byScan.providerId).toBe(700);

    await expect(
      viewGiteePr({ repo: "openstring/deepmdt-frontend-pc", prNumber: 404 }, deps),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      viewGiteePr({ repo: "openstring/deepmdt-frontend-pc", prNumber: 0 }, { ...deps }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  test("requires an explicit enterprise token and never falls back to a v5 private token", async () => {
    const fetch: NonNullable<GiteeApiDeps["fetch"]> = async (url) => {
      throw new Error(`No request allowed: ${url}`);
    };
    await expect(
      createOrUpdateGiteePr(
        {
          repo: "openstring/deepmdt-frontend-pc",
          headBranch: "feat/req-001",
          baseBranch: "master",
          title: "PR",
          body: "body",
        },
        { enterpriseToken: null, fetch },
      ),
    ).rejects.toMatchObject({
      code: "invalid_input",
      details: { upstreamErrorCode: "gitee_enterprise_token_missing" },
    });
    await expect(
      viewGiteePr(
        { repo: "openstring/deepmdt-frontend-pc", prNumber: 1 },
        { enterpriseToken: null, fetch },
      ),
    ).rejects.toMatchObject({ details: { upstreamErrorCode: "gitee_enterprise_token_missing" } });
  });
});
