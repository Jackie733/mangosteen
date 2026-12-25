import { describe, expect, test } from "bun:test";
import {
  createOrUpdateGiteePr,
  inspectGiteeEnvironment,
  parseGiteeRepoFromRemoteUrl,
  viewGiteePr,
  type GiteeApiDeps,
} from "../../src/core/gitee.ts";

const ENTERPRISE_TOKEN = "enterprise-secret-value";
const LEGACY_PRIVATE_TOKEN = "private-secret-value";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

type MockCall = { method: string; url: URL; body?: Record<string, unknown> };

describe("Gitee remote URL parsing", () => {
  test("parses SSH and HTTPS Gitee remotes", () => {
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

  test("inspectGiteeEnvironment reports token missing, ready state, and redacts token on errors", async () => {
    const missing = await inspectGiteeEnvironment(process.cwd(), null, {
      enterpriseToken: null,
      getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
    });
    expect(missing.ready).toBe(false);
    expect(missing.reasonCode).toBe("token_missing");
    expect(missing.detectedRepo).toBe("openstring/deepmdt-frontend-pc");
    expect(missing.detectedEnterprise).toBe("openstring");

    const ok = await inspectGiteeEnvironment(process.cwd(), null, {
      enterpriseToken: ENTERPRISE_TOKEN,
      getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
      fetch: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/enterprises/users") return json({ id: 1, login: "tsien", name: "Tsien" });
        if (p === "/enterprises/list") return json({ total_count: 1, data: [{ id: 456, path: "openstring" }] });
        if (p === "/enterprises/456/projects") {
          return json({
            total_count: 1,
            data: [{ id: 1, path_with_namespace: "openstring/deepmdt-frontend-pc" }],
          });
        }
        return json({ message: "Not found" }, 404);
      },
    });
    expect(ok.ready).toBe(true);
    expect(ok.authenticated).toBe(true);
    expect(ok.account).toBe("tsien");
    expect(ok.repoAccessible).toBe(true);

    const authErr = await inspectGiteeEnvironment(process.cwd(), null, {
      enterpriseToken: ENTERPRISE_TOKEN,
      getRemoteUrl: async () => "git@gitee.com:openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
      fetch: async () => json({ message: `bad token ${ENTERPRISE_TOKEN}` }, 401),
    });
    expect(authErr.ready).toBe(false);
    expect(authErr.reasonCode).toBe("auth_failed");
    expect(authErr.reason).not.toContain(ENTERPRISE_TOKEN);
    expect(authErr.reason).toContain("[REDACTED]");

    // Embedded HTTPS credentials in git remote URL must never leak into inspectGiteeEnvironment output.
    const withCredRemote = await inspectGiteeEnvironment(process.cwd(), null, {
      enterpriseToken: null,
      getRemoteUrl: async () => "https://test:fake-remote-secret@gitee.com/openstring/deepmdt-frontend-pc.git",
      resolveDefaultBaseBranch: async () => "master",
    });
    expect(withCredRemote.detectedRepo).toBe("openstring/deepmdt-frontend-pc");
    expect(withCredRemote.detectedEnterprise).toBe("openstring");
    expect(JSON.stringify(withCredRemote)).not.toContain("fake-remote-secret");
    expect("remoteUrl" in withCredRemote).toBe(false);
  });
});
