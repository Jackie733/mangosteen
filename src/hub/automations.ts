import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson } from "../core/fs.ts";
import type { GiteeSnapshot } from "./automation_gitee.ts";
import { nextAutomationAt, parseAutomation } from "./automation_schedule.ts";
import type { AutomationInput, AutomationReport, AutomationRule, AutomationRun } from "./automation_types.ts";

interface StoredRule {
  schemaVersion: 1;
  id: string;
  input: AutomationInput;
  nextAt: number | null;
  active: Pick<AutomationRun, "at" | "trigger"> | null;
  history: AutomationRun[];
  snapshot?: GiteeSnapshot;
  attention: string | null;
  notice: AutomationRule["notice"];
}

interface QueryResult {
  report: AutomationReport;
  snapshot?: GiteeSnapshot;
  notify: boolean;
}

type Query = (input: AutomationInput, previous: GiteeSnapshot | undefined, now: number, signal: AbortSignal) => Promise<QueryResult>;

export interface AutomationUpdate {
  attentionCount: number;
  title?: string;
  body?: string;
}

function view(rule: StoredRule): AutomationRule {
  const { name, schedule, action, enabled, notify } = rule.input;
  const { id, nextAt, active, history, attention, notice } = rule;
  const last = history[0];
  return {
    name, schedule, action, enabled, notify, id, nextAt, running: !!active, attention, notice,
    lastRun: last ? { at: last.at, status: last.status, trigger: last.trigger, summary: last.summary } : null,
  };
}

function sameQuery(a: AutomationInput, b: AutomationInput) {
  return a.token === b.token && JSON.stringify(a.action) === JSON.stringify(b.action);
}

function historyWith(rule: StoredRule, run: AutomationRun) {
  return [run, ...rule.history.slice(0, 29)];
}

function failure(error: unknown): string {
  if (error instanceof MangosteenError) return error.message;
  if (error instanceof Error && error.name === "TimeoutError") return "查询超时，请检查网络或模型状态";
  return "查询失败，请检查连接与授权";
}

/** One owner per Hub runtime. All state transitions commit synchronously before yielding to I/O. */
export class AutomationService {
  private readonly rules = new Map<string, StoredRule>();
  private readonly previews = new Set<string>();
  private readonly shutdown = new AbortController();
  private readonly directory: string;
  private timer?: ReturnType<typeof setInterval>;
  loadFailures = 0;

  constructor(
    hubDir: string,
    private readonly query: Query,
    private readonly onUpdate: (event: AutomationUpdate) => void,
    private readonly now = Date.now,
  ) {
    this.directory = path.join(hubDir, "automations");
  }

  start() {
    if (this.timer) return;
    if (fs.existsSync(this.directory)) {
      for (const file of fs.readdirSync(this.directory, { withFileTypes: true })) {
        if (!file.isFile() || !/^[a-f0-9-]{36}\.json$/.test(file.name)) continue;
        try {
          const rule: StoredRule = JSON.parse(fs.readFileSync(path.join(this.directory, file.name), "utf8"));
          if (rule.schemaVersion !== 1 || `${rule.id}.json` !== file.name || !Array.isArray(rule.history) ||
            !(rule.nextAt === null || Number.isSafeInteger(rule.nextAt))) throw new Error("Invalid automation");
          rule.input = parseAutomation(rule.input);
          if (rule.active) {
            const summary = "上次运行因 Hub 退出中断，未自动重试";
            this.commit({ ...rule, active: null, attention: summary, history: historyWith(rule, { ...rule.active, status: "failed", summary }) });
          } else {
            this.rules.set(rule.id, rule);
          }
        } catch {
          this.loadFailures++;
          console.error(`[mangosteen] 无法加载自动化 ${file.name}，已保留原文件`);
        }
      }
    }
    this.tick(true);
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.shutdown.abort();
  }

  get attentionCount() {
    let count = this.loadFailures;
    for (const rule of this.rules.values()) if (rule.attention) count++;
    return count;
  }

  private commit(rule: StoredRule, notify = false) {
    atomicWriteJson(path.join(this.directory, `${rule.id}.json`), rule, 0o600);
    this.rules.set(rule.id, rule);
    this.onUpdate({ attentionCount: this.attentionCount, ...(notify && rule.notice ? { title: rule.input.name, body: rule.notice.body } : {}) });
  }

  private get(id: string) {
    const rule = this.rules.get(id);
    if (!rule) throw new MangosteenError("not_found", "自动化不存在");
    return rule;
  }

  private idle(id: string) {
    const rule = this.get(id);
    if (rule.active || this.previews.has(id)) throw new MangosteenError("already_running", "该自动化正在运行，请等待完成");
    return rule;
  }

  list() {
    return Array.from(this.rules.values(), view);
  }

  history(id: string) {
    return this.get(id).history;
  }

  save(body: Record<string, unknown>, id?: string) {
    const old = id ? this.idle(id) : undefined;
    const toggle = old && Object.keys(body).length === 1 && "enabled" in body;
    const input = parseAutomation(toggle ? { ...old.input, enabled: body.enabled } : body, old?.input.token);
    const unchanged = old && sameQuery(old.input, input);
    const keepTime = old?.input.enabled && JSON.stringify(old.input.schedule) === JSON.stringify(input.schedule);
    const rule: StoredRule = {
      schemaVersion: 1, id: old?.id ?? randomUUID(), input, active: null,
      nextAt: !input.enabled ? null : keepTime ? old.nextAt : nextAutomationAt(input.schedule, this.now()),
      history: old?.history ?? [], snapshot: unchanged ? old.snapshot : undefined,
      notice: unchanged && input.notify ? old.notice : null, attention: unchanged ? old.attention : null,
    };
    this.commit(rule);
    return view(rule);
  }

  remove(id: string) {
    this.idle(id);
    fs.unlinkSync(path.join(this.directory, `${id}.json`));
    this.rules.delete(id);
    this.onUpdate({ attentionCount: this.attentionCount });
  }

  async preview(body: Record<string, unknown>, signal: AbortSignal) {
    const old = typeof body.id === "string" ? this.idle(body.id) : undefined;
    const input = parseAutomation(body, old?.input.token);
    if (old) this.previews.add(old.id);
    try {
      const previous = old && sameQuery(old.input, input) ? old.snapshot : undefined;
      // A trial before the first successful poll is a full preview, not a saved baseline.
      const trial = input.action.kind === "changes" && !previous
        ? { ...input, action: { ...input.action, kind: "digest" as const } }
        : input;
      const result = await this.query(trial, previous, this.now(), AbortSignal.any([signal, this.shutdown.signal, AbortSignal.timeout(120_000)]));
      return result.report;
    } catch (error) {
      throw new MangosteenError("execution_failed", failure(error));
    } finally {
      if (old) this.previews.delete(old.id);
    }
  }

  run(id: string) {
    return this.launch(this.idle(id), "manual");
  }

  private launch(rule: StoredRule, trigger: AutomationRun["trigger"]) {
    const active = { trigger, at: this.now() };
    this.commit({ ...rule, active });
    void this.finish(rule, active).catch(() => {
      // Never run again on an uncommitted baseline. Restart recovery will expose the interruption.
      console.error(`[mangosteen] 无法保存自动化 ${rule.id} 运行结果`);
    });
    return view(this.get(rule.id));
  }

  private async finish(rule: StoredRule, active: NonNullable<StoredRule["active"]>) {
    const { input } = rule;
    let result: QueryResult;
    let attention: string | null = null;
    try {
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(input.action.kind === "ask" ? 900_000 : 120_000)]);
      result = await this.query(input, rule.snapshot, active.at, signal);
    } catch (error) {
      attention = failure(error);
      result = { report: { summary: attention }, snapshot: rule.snapshot, notify: rule.attention !== attention };
    }
    if (this.shutdown.signal.aborted) return;
    // An intervening tick may have recorded a skipped occurrence while this query was pending.
    const current = this.get(rule.id);
    const run: AutomationRun = { ...active, ...result.report, status: attention ? "failed" : "success" };
    const notify = input.notify && result.notify;
    const notice = notify ? { at: this.now(), body: run.summary } : current.notice;
    this.commit({ ...current, history: historyWith(current, run), snapshot: result.snapshot, active: null, attention, notice }, notify);
  }

  tick(startup = false) {
    const now = this.now();
    for (const rule of this.rules.values()) {
      if (rule.nextAt === null || rule.nextAt > now || !rule.input.enabled) continue;
      try {
        const nextAt = nextAutomationAt(rule.input.schedule, now, rule.nextAt);
        const missed = startup || now - rule.nextAt >= 60_000;
        if (missed || rule.active || this.previews.has(rule.id)) {
          const run: AutomationRun = {
            at: rule.nextAt, trigger: "scheduled", status: "skipped",
            summary: missed ? "错过计划时间，已跳过，不补跑" : "上次运行尚未结束，已跳过",
          };
          this.commit({ ...rule, nextAt, history: historyWith(rule, run) });
        } else {
          this.launch({ ...rule, nextAt }, "scheduled");
        }
      } catch {
        console.error(`[mangosteen] 无法调度自动化 ${rule.id}`);
      }
    }
  }
}
