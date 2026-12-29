import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import { AutomationService, type AutomationUpdate } from "../../src/hub/automations.ts";
import { nextAutomationAt, parseAutomation } from "../../src/hub/automation_schedule.ts";
import { createHubApiHandler } from "../../src/server/hub_api.ts";
import { HubExecutor } from "../../src/hub/executor.ts";

const weekdays = { kind: "weekdays", time: "09:00", timeZone: "Asia/Shanghai" } as const;
const input = {
  name: "Gitee 变更提醒", action: { kind: "changes", repos: ["org/app"] }, token: "secret-marker",
  schedule: { kind: "interval", hours: 2 }, enabled: true, notify: true,
};
const HOUR = 3_600_000;
const dirs: string[] = [];
const services: AutomationService[] = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-automations-"));
  dirs.push(dir);
  const updates: AutomationUpdate[] = [];
  const clock = { now: Date.parse("2026-07-10T08:59:50+08:00") };
  function start(query: ConstructorParameters<typeof AutomationService>[1]) {
    const service = new AutomationService(dir, query, (event) => updates.push(event), () => clock.now);
    services.push(service);
    service.start();
    return service;
  }
  return { dir, updates, clock, start };
}

afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop automations", () => {
  test("weekday mornings skip weekends, DST gaps are skipped and a repeated hour runs once", () => {
    expect(nextAutomationAt(weekdays, Date.parse("2026-07-10T01:00Z"))).toBe(Date.parse("2026-07-13T01:00Z"));
    const daily = { kind: "daily", time: "02:30", timeZone: "America/New_York" } as const;
    expect(nextAutomationAt(daily, Date.parse("2026-03-08T05:00Z"))).toBe(Date.parse("2026-03-09T06:30Z"));
    expect(nextAutomationAt({ ...daily, time: "01:30" }, Date.parse("2026-11-01T05:30Z"))).toBe(Date.parse("2026-11-02T06:30Z"));
    for (const schedule of [{ ...weekdays, time: "24:00" }, { ...weekdays, timeZone: "Zzz/Invalid" }, { kind: "interval", hours: 0 }]) {
      expect(() => parseAutomation({ ...input, schedule })).toThrow(MangosteenError);
    }
    expect(() => parseAutomation({ ...input, action: { kind: "digest", repos: ["../bad"] } })).toThrow(MangosteenError);
  });

  test("09:00 runs once, preview cannot consume the baseline, pause permits manual execution", async () => {
    const { clock, start, updates } = fixture();
    const service = start(async (_, previous) => ({
      report: { summary: previous ? "有更新" : "首次" }, snapshot: {}, notify: !!previous,
    }));
    const rule = service.save({ ...input, schedule: weekdays });
    await service.preview({ ...input, id: rule.id }, new AbortController().signal);
    expect(service.history(rule.id)).toEqual([]);
    clock.now += 10_000;
    service.tick();
    service.tick();
    await Promise.resolve();
    expect(service.history(rule.id).map((run) => run.summary)).toEqual(["首次"]);
    expect(updates.filter((u) => u.title)).toEqual([]);
    expect(service.save({ enabled: false }, rule.id).nextAt).toBeNull();
    clock.now += 72 * HOUR;
    service.tick();
    service.run(rule.id);
    await Promise.resolve();
    expect(updates.at(-1)?.body).toBe("有更新");
    expect(service.history(rule.id).map((run) => run.trigger)).toEqual(["manual", "scheduled"]);
    expect(service.save({ enabled: true }, rule.id).nextAt).toBe(clock.now + 24 * HOUR);
  });

  test("overlap, sleep and interrupted execution never replay missed intervals or shift the 2-hour cadence", async () => {
    const { clock, start } = fixture();
    const gate = Promise.withResolvers<void>();
    const service = start(async () => {
      await gate.promise;
      return { report: { summary: "ok" }, notify: true };
    });
    const rule = service.save(input);
    const initial = clock.now;
    clock.now += 2 * HOUR;
    service.tick();
    expect(service.list()[0]?.running).toBe(true);
    expect(() => service.run(rule.id)).toThrow("正在运行");
    expect(() => service.remove(rule.id)).toThrow("正在运行");
    clock.now += 2 * HOUR;
    service.tick();
    expect(service.history(rule.id)[0]).toMatchObject({ status: "skipped", at: clock.now });
    service.stop();
    clock.now += 5 * HOUR;
    const restored = start(async () => ({ report: { summary: "恢复" }, notify: true }));
    gate.resolve();
    await gate.promise;
    expect(restored.list()[0]?.nextAt).toBe(initial + 10 * HOUR);
    expect(restored.history(rule.id).map((run) => run.status)).toEqual(["skipped", "failed", "skipped"]);
    clock.now += 4 * HOUR;
    restored.tick();
    expect(restored.list()[0]?.nextAt).toBe(initial + 14 * HOUR);
    expect(restored.history(rule.id)[0].summary).toContain("不补跑");
  });

  test("failure is not an empty success; preserve the previous snapshot across restart and reset on scope changes", async () => {
    const { dir, start, updates } = fixture();
    const service = start(async () => ({ report: { summary: "基线" }, snapshot: {}, notify: false }));
    const rule = service.save(input);
    service.run(rule.id);
    await Promise.resolve();
    service.stop();
    const file = path.join(dir, "automations", `${rule.id}.json`);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    let failed = true;
    const restored = start(async ({ token }, previous) => {
      if (failed) throw new MangosteenError("execution_failed", "凭据已失效");
      return { report: { summary: previous && token === input.token ? "对比成功" : "新基线" }, notify: false };
    });
    for (let i = 0; i < 2; i++) {
      restored.run(rule.id);
      await Promise.resolve();
    }
    expect(restored.attentionCount).toBe(1);
    expect(updates.filter((u) => u.title).map((u) => u.body)).toEqual(["凭据已失效"]);
    failed = false;
    restored.save({ ...input, token: undefined, name: "改名" }, rule.id);
    restored.run(rule.id);
    await Promise.resolve();
    expect(restored.list()[0].lastRun?.summary).toBe("对比成功");
    expect(restored.attentionCount).toBe(0);
    restored.save({ ...input, action: { kind: "changes", repos: ["org/new"] } }, rule.id);
    restored.run(rule.id);
    await Promise.resolve();
    expect(restored.list()[0].lastRun?.summary).toBe("新基线");
    expect(JSON.stringify([restored.list(), updates, restored.history(rule.id)])).not.toContain(input.token);
    restored.remove(rule.id);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("API rejects nonlocal and proxied access, never returns the saved token, and separates manual runs from previews", async () => {
    const { dir, start } = fixture();
    const automations = start(async () => ({ report: { summary: "2 项", text: "详情" }, notify: true }));
    const executor = new HubExecutor({ initialHarnesses: [] });
    const handler = createHubApiHandler({
      defaultRoot: dir, hubDir: dir, hubMode: true, executor, automations,
      reloadWebBundle: async () => ({ reloaded: false }), broadcastUi() {}, ensureWatcherFor() {}, handleProjectApi: async () => null,
    });
    const call = async (path: string, method = "GET", body?: unknown, isLocal = true) => {
      const url = new URL(`http://127.0.0.1/api/hub/automations${path}`);
      const response = await handler(new Request(url, { method, body: JSON.stringify(body) }), url, { isLocal });
      const data = await response.text();
      expect(data).not.toContain(input.token);
      return JSON.parse(data);
    };
    try {
      await expect(call("", "GET", undefined, false)).rejects.toMatchObject({ code: "forbidden" });
      await expect(call("", "POST", input, false)).rejects.toMatchObject({ code: "forbidden" });
      const { rule } = await call("", "POST", { ...input, schedule: { kind: "manual" } });
      expect(rule.nextAt).toBeNull();
      expect((await call("/preview", "POST", { ...input, id: rule.id, token: undefined })).report.text).toBe("详情");
      expect((await call(`/${rule.id}/history`)).runs).toEqual([]);
      await call(`/${rule.id}/run`, "POST");
      expect((await call(`/${rule.id}/history`)).runs[0].text).toBe("详情");
      expect((await call("")).rules[0].lastRun.text).toBeUndefined();
      await call(`/${rule.id}`, "DELETE");
      expect((await call("")).rules).toEqual([]);
    } finally {
      handler.stop();
      await executor.shutdownAll();
    }
  });
});
