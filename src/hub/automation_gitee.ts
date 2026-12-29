import { MangosteenError } from "../core/errors.ts";
import { isRecord, isSafeInt, isSafeText } from "../core/validate.ts";
import type { AutomationAction, AutomationItem, AutomationReport } from "./automation_types.ts";

interface Issue {
  title: string;
  group: AutomationItem["group"];
  status: string;
  priority: number;
  deadline: number | null;
}

// Keys are owner/repo#number, never URLs supplied by the API.
export type GiteeSnapshot = Record<string, Issue>;

const PAGE_SIZE = 100;
const PRIORITIES = ["未指定", "不重要", "次要", "主要", "严重"];
const BUG = /\bbug\b|缺陷|漏洞/iu;
const HOUR = 3_600_000;

export function isGiteeRepo(value: string): boolean {
  return /^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(value);
}

function requireData(ok: unknown): asserts ok {
  if (!ok) throw new MangosteenError("execution_failed", "Gitee 返回的数据不完整或格式有误");
}

function pageCount(headers: Headers, name: string, expected?: number): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return expected;
  const value = Number(raw);
  requireData(/^\d+$/.test(raw) && isSafeInt(value) && (expected === undefined || expected === value));
  return value;
}

function parseDeadline(value: unknown): number | null {
  if (value == null) return null;
  requireData(typeof value === "string" && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value));
  // Date-only deadlines last through the specified day in China, independent of the Hub's timezone.
  const day = Date.parse(value.slice(0, 10));
  const time = Date.parse(value.length === 10 ? `${value}T23:59:59.999+08:00` : value);
  requireData(Number.isFinite(time) && new Date(day).toISOString().startsWith(value.slice(0, 10)));
  return time;
}

function formatDeadline(time: number | null): string {
  if (time === null) return "未设置";
  const local = new Date(time + 8 * HOUR).toISOString();
  return local.endsWith("T23:59:59.999Z") ? local.slice(0, 10) : local.slice(0, 19).replace("T", " ");
}

function isBug(row: Record<string, unknown>, title: string): boolean {
  const type = row.issue_type_detail;
  const labels = row.labels ?? [];
  requireData(Array.isArray(labels));
  return (
    (isRecord(type) && (BUG.test(String(type.ident)) || BUG.test(String(type.title)))) ||
    (typeof row.issue_type === "string" && BUG.test(row.issue_type)) ||
    labels.some((label) => isRecord(label) && typeof label.name === "string" && BUG.test(label.name)) ||
    /^[【\[]?(?:bug\b|缺陷|漏洞)/iu.test(title)
  );
}

function collectIssue(snapshot: GiteeSnapshot, repo: string, state: string, login: string, row: unknown): void {
  requireData(isRecord(row) && typeof row.state === "string" && ["open", "progressing", "closed", "rejected"].includes(row.state));
  if (row.state !== state || row.assignee === null) return;
  requireData(isRecord(row.assignee) && typeof row.assignee.login === "string");
  if (row.assignee.login.toLowerCase() !== login.toLowerCase()) return;

  const { number, title, issue_state_detail: detail } = row;
  const priority = row.priority ?? 0;
  requireData(typeof number === "string" && /^[a-zA-Z0-9]+$/.test(number) && isSafeText(title, 4096));
  requireData(isSafeInt(priority) && priority < PRIORITIES.length);
  const key = `${repo}#${number}`;
  if (snapshot[key]) throw new MangosteenError("execution_failed", "Gitee 分页结果重复，请重新查询");
  const status = state === "open" ? "待办" : "进行中";
  const custom = isRecord(detail) ? detail.title : row.issue_state;
  requireData(custom == null || isSafeText(custom, 256));
  snapshot[key] = {
    title,
    group: isBug(row, title) ? "Bug" : "需求",
    status: custom && custom !== status && custom !== `${status}的` ? `${status}（${custom}）` : status,
    priority,
    deadline: parseDeadline(row.deadline),
  };
}

function makeReport(digest: boolean, snapshot: GiteeSnapshot, previous: GiteeSnapshot | undefined, now: number) {
  const items: AutomationItem[] = [];
  let bugs = 0;
  let overdue = 0;
  let soon = 0;
  for (const key in snapshot) {
    const issue = snapshot[key];
    const old = previous?.[key];
    const { title, group, status, priority, deadline } = issue;
    const statusChanged = old && old.status !== status;
    const priorityChanged = old && old.priority !== priority;
    const dueChanged = old && old.deadline !== deadline;
    if (!digest && old && !statusChanged && !priorityChanged && !dueChanged) continue;
    if (group === "Bug") bugs++;
    const details = [key];
    if (previous && !old) details.push("新分配");
    details.push(statusChanged ? `状态：${old.status} → ${status}` : status);
    details.push(`优先级：${priorityChanged ? `${PRIORITIES[old.priority]} → ` : ""}${PRIORITIES[priority]}`);
    if (deadline !== null || dueChanged) {
      details.push(`截止：${dueChanged ? `${formatDeadline(old.deadline)} → ` : ""}${formatDeadline(deadline)}`);
      if (deadline !== null && deadline < now) {
        details.push("已逾期");
        overdue++;
      } else if (deadline !== null && deadline <= now + 48 * HOUR) {
        details.push("即将到期");
        soon++;
      }
    }
    items.push({ title, group, url: `https://gitee.com/${key.replace("#", "/issues/")}`, detail: details.join(" · ") });
  }
  if (!digest && previous) {
    for (const key in previous) {
      if (snapshot[key]) continue;
      const { title, group } = previous[key];
      items.push({ title, group, url: `https://gitee.com/${key.replace("#", "/issues/")}`, detail: `${key} · 已移出（可能已关闭、拒绝或转派）` });
    }
    const summary = items.length ? `自上次成功查询以来，${items.length} 项有变化` : "自上次成功查询以来无变化";
    return { report: { summary, items }, notify: items.length > 0 };
  }
  const counts = `我负责的未关闭事项：需求 ${items.length - bugs} 项，Bug ${bugs} 项；已逾期 ${overdue} 项，48 小时内到期 ${soon} 项`;
  const summary = digest ? counts : `首次查询已建立基线，不发送提醒。${counts}`;
  return { report: { summary, items }, notify: digest };
}

export async function queryGitee(
  action: Extract<AutomationAction, { repos: string[] }>,
  token: string,
  previous: GiteeSnapshot | undefined,
  now: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ report: AutomationReport; snapshot: GiteeSnapshot; notify: boolean }> {
  if (!token.trim()) throw new MangosteenError("invalid_input", "请提供 Gitee 私人令牌");
  if (!action.repos.length || !action.repos.every(isGiteeRepo)) {
    throw new MangosteenError("invalid_input", "请填写有效的 Gitee 仓库路径（owner/repo）");
  }
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  async function get(path: string) {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`https://gitee.com/api/v5/${path}`, { method: "GET", headers, redirect: "error", signal });
    } catch {
      // Fetch errors and response bodies can contain credentials. Never persist them in run history.
      throw new MangosteenError("execution_failed", signal.aborted ? "Gitee 查询超时或已取消" : "无法连接 Gitee，请检查网络");
    }
    if (response.status !== 200) {
      const hint = response.status === 429 ? "请求过于频繁，请稍后重试"
        : response.status >= 500 ? "请稍后重试" : "请检查令牌、仓库路径和访问权限";
      throw new MangosteenError("execution_failed", `Gitee 查询失败（HTTP ${response.status}），${hint}`);
    }
    try {
      const data: unknown = await response.json();
      return { data, headers: response.headers };
    } catch {
      throw new MangosteenError("execution_failed", signal.aborted ? "Gitee 查询超时或已取消" : "无法读取 Gitee 返回的数据");
    }
  }

  const { data: user } = await get("user");
  requireData(isRecord(user) && isSafeText(user.login, 256));
  const snapshot: GiteeSnapshot = {};
  // Gitee v5 defaults to open only. Fetch progressing separately rather than paging through closed history.
  for (const repo of new Set(action.repos)) {
    for (const state of ["open", "progressing"]) {
      const params = new URLSearchParams({ assignee: user.login, state, sort: "created", direction: "asc", per_page: String(PAGE_SIZE) });
      let count = 0;
      let total: number | undefined;
      let pages: number | undefined;
      for (let page = 1; ; page++) {
        if (page > 100) throw new MangosteenError("execution_failed", "Gitee 返回的事项过多，请缩小查询范围");
        const { data, headers } = await get(`repos/${repo}/issues?${params}&page=${page}`);
        requireData(Array.isArray(data) && data.length <= PAGE_SIZE);
        for (const row of data) collectIssue(snapshot, repo, state, user.login, row);
        count += data.length;
        pages = pageCount(headers, "total_page", pages);
        total = pageCount(headers, "total_count", total);
        const more = pages !== undefined ? page < pages : total !== undefined ? count < total : data.length === PAGE_SIZE;
        requireData(pages !== 0 || count === 0);
        requireData(total === undefined || (more ? count < total : count === total));
        if (!more) break;
        requireData(data.length > 0);
      }
    }
  }
  return { ...makeReport(action.kind === "digest", snapshot, previous, now), snapshot };
}
