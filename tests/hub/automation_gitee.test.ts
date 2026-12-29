import { describe, expect, test } from "bun:test";
import { MangosteenError } from "../../src/core/errors.ts";
import { queryGitee, type GiteeSnapshot } from "../../src/hub/automation_gitee.ts";

const token = "private-test-token";
const now = Date.parse("2026-07-10T09:00:00+08:00");
const user = { login: "Dev-A", name: "开发者" };
const signal = new AbortController().signal;
const changes = { kind: "changes" as const, repos: ["team/project"] };

function issue(number: string, extra: Record<string, unknown> = {}) {
  return { number, title: `事项 ${number}`, state: "open", assignee: { login: "dev-a" }, ...extra };
}

function api(issues: (url: URL) => Response) {
  const requests: { url: URL; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    requests.push({ url, init });
    return url.pathname === "/api/v5/user" ? Response.json(user) : issues(url);
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function run(rows: { state: string }[], previous?: GiteeSnapshot, kind: "changes" | "digest" = "changes") {
  const { fetchImpl } = api((url) => Response.json(rows.filter((row) => row.state === url.searchParams.get("state"))));
  return queryGitee({ ...changes, kind }, token, previous, now, signal, fetchImpl);
}

describe("Gitee automation", () => {
  test("previews assigned open and progressing issues without notifying or trusting upstream URLs", async () => {
    const { requests, fetchImpl } = api((url) => {
      if (url.pathname.includes("/other/")) {
        return Response.json([issue("I1", { title: "另一个仓库", labels: [{ name: "BUG" }] })]);
      }
      if (url.searchParams.get("state") === "progressing") {
        return Response.json([issue("I2", {
          state: "progressing", issue_type_detail: { title: "缺陷" }, issue_state_detail: { title: "待验证" },
          deadline: "2026-07-09", priority: 4, html_url: "javascript:alert(1)",
        })]);
      }
      return Response.json([
        issue("I1", { deadline: "2026-07-10", body: token }),
        issue("I3", { assignee: null, collaborators: [user] }),
        issue("I4", { assignee: { login: "another", name: user.name } }),
        issue("I5", { state: "closed" }), issue("I6", { state: "rejected" }),
      ]);
    });
    const action = { ...changes, repos: ["team/project", "team/other", "team/project"] };
    const result = await queryGitee(action, token, undefined, now, signal, fetchImpl);
    expect(result.notify).toBe(false);
    expect(result.report.summary).toContain("建立基线");
    expect(result.report.summary).toContain("需求 1 项，Bug 2 项");
    const items = result.report.items!;
    expect(items.map((item) => item.title)).toEqual(["事项 I1", "事项 I2", "另一个仓库"]);
    expect(items[0]!.detail).toContain("即将到期");
    expect(items[1]!.detail).toContain("已逾期");
    expect(items[1]!.detail).toContain("待验证");
    expect(items[1]!.url).toBe("https://gitee.com/team/project/issues/I2");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(requests).toHaveLength(5);
    for (const { url, init } of requests) {
      expect(url.origin).toBe("https://gitee.com");
      expect(url.href).not.toContain(token);
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBe(signal);
      if (url.pathname !== "/api/v5/user") expect(url.searchParams.get("assignee")).toBe(user.login);
    }
  });

  test("compares successful snapshots by identity, ignoring title edits, order and equivalent instants", async () => {
    const first = await run([
      issue("I1", { priority: 2, deadline: "2026-07-12T09:00:00+08:00" }),
      issue("I2", { deadline: "2026-07-12T09:00:01+08:00" }),
      issue("I3", { issue_type: "Bug" }),
    ]);
    expect(first.report.items![0]!.detail).toContain("即将到期");
    expect(first.report.items![1]!.detail).not.toContain("即将到期");
    const previous = JSON.parse(JSON.stringify(first.snapshot));
    const next = [
      issue("I2", { title: "新标题", deadline: "2026-07-12T01:00:01Z" }),
      issue("I4"), issue("I1", { state: "progressing", priority: 4, deadline: null }),
    ];
    const diff = await run(next, previous);
    expect(diff.notify).toBe(true);
    const items = diff.report.items!;
    expect(items.map((item) => item.title)).toEqual(["事项 I4", "事项 I1", "事项 I3"]);
    expect(items[0]!.detail).toContain("新分配");
    expect(items[1]!.detail).toContain("待办 → 进行中");
    expect(items[1]!.detail).toContain("次要 → 严重");
    expect(items[1]!.detail).toContain("截止：2026-07-12 09:00:00 → 未设置");
    expect(items[2]!.detail).toContain("已移出");
    expect(items[2]!.group).toBe("Bug");
    const repeated = await run(next, diff.snapshot);
    expect(repeated.notify).toBe(false);
    expect(repeated.report.items).toEqual([]);
    const digest = await run(next, previous, "digest");
    expect(digest.notify).toBe(true);
    expect(digest.report.items!.map((item) => item.title)).toEqual(["新标题", "事项 I4", "事项 I1"]);
    expect(digest.report.items![1]!.detail).toContain("新分配");
  });

  test("empty baseline is a success, and a custom workflow change alone triggers a notification", async () => {
    const empty = await run([]);
    expect(empty.notify).toBe(false);
    expect((await run([], empty.snapshot, "digest")).notify).toBe(true);
    const added = await run([issue("I1", { issue_state: "待分派" })], empty.snapshot);
    expect(added.notify).toBe(true);
    const changed = await run([issue("I1", { issue_state: "待确认" })], added.snapshot);
    expect(changed.notify).toBe(true);
    expect(changed.report.items![0]!.detail).toContain("待确认");
  });

  test("paginates at 100 rows without headers and follows counts, never external links", async () => {
    const { requests, fetchImpl } = api(({ searchParams }) => {
      const page = Number(searchParams.get("page"));
      if (searchParams.get("state") === "open") {
        return Response.json(page === 1 ? Array.from({ length: 100 }, (_, i) => issue(`I${i}`)) : [issue("I100")]);
      }
      return Response.json([issue(`P${page}`, { state: "progressing" })], {
        headers: { total_count: "2", total_page: "2", Link: '<https://elsewhere.test/>; rel="next"' },
      });
    });
    const result = await queryGitee(changes, token, undefined, now, signal, fetchImpl);
    expect(result.report.items).toHaveLength(103);
    expect(requests.every(({ url }) => url.hostname === "gitee.com")).toBe(true);
  });

  test("rejects unsafe paths and cancellation before sending credentials", async () => {
    const { requests, fetchImpl } = api(() => Response.json([]));
    for (const repo of ["../repo", "owner/.", "x/y?token", "x/%2e%2e", "x/y/z", "x/" + "y".repeat(101)]) {
      await expect(queryGitee({ ...changes, repos: [repo] }, token, undefined, now, signal, fetchImpl)).rejects.toThrow("仓库路径");
    }
    await expect(queryGitee(changes, token, undefined, now, AbortSignal.abort(token), fetchImpl)).rejects.toThrow("取消");
    expect(requests).toHaveLength(0);
  });

  test("fails the entire run on truncated, duplicate, malformed or unauthorized later results without leaking secrets", async () => {
    const previous = await run([issue("I1")]);
    for (const response of [
      () => Response.json([issue("I2")], { headers: { total_page: "1", total_count: "2" } }),
      () => Response.json([issue("I2")], { headers: { total_page: "2" } }),
      () => Response.json([issue("../escape")]),
      () => Response.json([issue("I2", { deadline: "2026-02-30" })]),
      () => Response.json({ error: token }),
      () => new Response(token),
      () => new Response(token, { status: 401, statusText: token }),
      () => new Response(null, { status: 302, headers: { location: `https://elsewhere.test/${token}` } }),
      () => { throw new Error(`Failed to fetch: ${token}`); },
    ]) {
      const { fetchImpl } = api(({ pathname }) => pathname.includes("/other/") ? response() : Response.json([issue("I1")]));
      const action = { ...changes, repos: ["team/project", "team/other"] };
      const error = await queryGitee(action, token, previous.snapshot, now, signal, fetchImpl).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(MangosteenError);
      expect(String(error)).not.toContain(token);
      expect(JSON.stringify(error)).not.toContain(token);
    }
  });
});
