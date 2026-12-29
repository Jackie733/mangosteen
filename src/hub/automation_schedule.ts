import { MangosteenError } from "../core/errors.ts";
import { TASK_ID_RE } from "../core/validate.ts";
import { isGiteeRepo } from "./automation_gitee.ts";
import type { AutomationAction, AutomationInput, AutomationSchedule } from "./automation_types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function invalid(message: string): never {
  throw new MangosteenError("invalid_input", message);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("自动化配置格式不正确");
  return value as Record<string, unknown>;
}

function calendar(timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  } catch {
    invalid("请选择有效的时区");
  }
}

function parseSchedule(raw: unknown): AutomationSchedule {
  const { kind, hours, time, timeZone } = object(raw);
  if (kind === "manual") return { kind };
  if (kind === "interval") {
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) invalid("间隔应为 1 至 168 整小时");
    return { kind, hours };
  }
  if (kind !== "weekdays" && kind !== "daily") invalid("不支持的自动化周期");
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) invalid("时间格式应为 HH:mm");
  if (typeof timeZone !== "string" || !timeZone.trim()) invalid("请选择时区");
  return { kind, time, timeZone: calendar(timeZone).resolvedOptions().timeZone };
}

function parseAction(raw: unknown): AutomationAction {
  const { kind, projectId, taskId, question, repos } = object(raw);
  if (kind === "ask") {
    if (typeof projectId !== "string" || !projectId || typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
      invalid("请选择已有的项目和任务");
    }
    if (typeof question !== "string" || !question.trim() || Buffer.byteLength(question) > 32 * 1024) invalid("问题不能为空且不能超过 32KB");
    return { kind, projectId, taskId, question: question.trim() };
  }
  if (kind !== "digest" && kind !== "changes") invalid("未知的自动化操作");
  if (!Array.isArray(repos) || !repos.length || repos.length > 20) invalid("请指定 1 至 20 个 Gitee 仓库");
  const names = repos.map((name) => {
    if (typeof name !== "string" || !isGiteeRepo(name.trim())) {
      invalid("仓库请填写 owner/repo");
    }
    return name.trim();
  });
  return { kind, repos: [...new Set(names)].sort() };
}

export function parseAutomation(raw: unknown, savedToken?: string): AutomationInput {
  const { name, action, schedule, enabled, notify, token = savedToken } = object(raw);
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) invalid("请填写 100 字以内的名称");
  if (typeof enabled !== "boolean" || typeof notify !== "boolean") invalid("请指定启用和通知设置");
  const input: AutomationInput = { name: name.trim(), action: parseAction(action), schedule: parseSchedule(schedule), enabled, notify };
  if (input.action.kind !== "ask") {
    if (typeof token !== "string" || !/^[!-~]{1,1024}$/.test(token.trim())) invalid("请填写 Gitee 私人令牌");
    input.token = token.trim();
  }
  return input;
}

/** The next strictly future occurrence. Intervals stay anchored even after a suspended clock. */
export function nextAutomationAt(schedule: AutomationSchedule, now: number, anchor = now): number | null {
  if (schedule.kind === "manual") return null;
  if (schedule.kind === "interval") {
    const period = schedule.hours * HOUR;
    return anchor + (Math.floor((now - anchor) / period) + 1) * period;
  }
  // Represent local wall time on a UTC calendar, then invert the offset for each candidate date.
  const formatter = calendar(schedule.timeZone);
  const local = (at: number) => {
    const fields: Record<string, number> = {};
    for (const p of formatter.formatToParts(at)) if (p.type !== "literal") fields[p.type] = Number(p.value);
    return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
  };
  const [hour, minute] = schedule.time.split(":").map(Number);
  const today = Math.floor(local(now) / DAY) * DAY;
  for (let i = 0; i < 8; i++) {
    const date = today + i * DAY;
    const weekday = new Date(date).getUTCDay();
    if (schedule.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    const wall = date + hour * HOUR + minute * 60_000;
    // Start with yesterday's offset for the first instance of a repeated hour. Skip DST gaps.
    let at = wall - DAY;
    for (let step = 0; step < 3; step++) {
      const delta = wall - local(at);
      if (!delta) {
        if (at > now) return at;
        break;
      }
      at += delta;
    }
  }
  invalid("无法计算下次运行时间");
}
