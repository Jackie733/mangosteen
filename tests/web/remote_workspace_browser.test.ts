import { expect, setSystemTime } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildTaskDeepLink } from "../../src/hub/notifications.ts";
import { registerHubProject, resolveHubDir } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { configureRemoteGrant, setRemotePassword } from "../../src/server/remote_config.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();
const host = "127.0.0.1";
const capture = process.env.MANGOSTEEN_CAPTURE_UI === "1";
async function screenshot(page: Page, name: string) {
  if (!capture) return;
  fs.mkdirSync(".build/design", { recursive: true });
  await page.screenshot({ path: `.build/design/remote-${name}.png` });
}

runTest("authenticates a phone deep link, scopes live updates, restores after reconnect and clears on expiry", async () => {
  const root = makeTempGitRepo();
  const dir = resolveHubDir();
  await initProject(root, { name: "Mangosteen" });
  const project = registerHubProject(root).project;
  const task = await createTask(root, { title: "优化会话列表的滚动体验", worktree: { enabled: false } });
  const other = await createTask(root, { title: "更新主题色" });
  await appendTaskMessage(root, task.id, { role: "user", text: "切换任务后，希望能回到上次阅读的位置。" });
  await appendTaskMessage(root, task.id, {
    role: "assistant",
    text: ["已在会话列表中保留阅读位置。", "## 恢复阅读进度", "先定位消息，再还原相对顶部的偏移量。",
      "\`\`\`ts\nconst anchor = captureReadingAnchor(currentProject, currentTask, viewport.scrollTop);\n\`\`\`",
      "![示例](https://remote-image.invalid/photo.jpg)"].join("\n\n"),
  });
  fs.writeFileSync(path.join(root, "hello.ts"), "export const greeting = 'restored';\n");
  const probe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  const upstream = `http://${host}:${probe.port}`;
  await probe.stop(true);
  const key = path.join(dir, "test.key");
  const cert = path.join(dir, "test.crt");
  execFileSync("openssl", ["req", "-new", "-x509", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-newkey", "rsa:2048", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const requests: string[] = [];
  const activityPath = "/api/auth/activity";
  const reports = () => requests.filter(path => path === activityPath).length;
  let shortDeadline = false;
  let expire = false;
  let temporaryFailure = false;
  let closeStream: (() => void) | undefined;
  let handshakes = 0;
  // Local TLS termination exercises the actual Host/Origin checks, Secure cookie and WS upgrade.
  const gateway = Bun.serve<{ cookie: string; upstream?: WebSocket }>({
    hostname: host, port: 0, tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(req, server) {
      const url = new URL(req.url);
      requests.push(url.pathname);
      if (url.pathname === "/ws" && server.upgrade(req, { data: { cookie: req.headers.get("cookie") ?? "" } })) return;
      if (temporaryFailure && url.pathname.startsWith("/api/tasks/")) return Response.json({}, { status: 503 });
      if (expire && url.pathname.startsWith("/api/tasks/")) return Response.json({}, { status: 401 });
      const headers = new Headers(req.headers);
      headers.set("x-forwarded-proto", "https");
      headers.set("accept-encoding", "identity");
      const response = await fetch(upstream + url.pathname + url.search, {
        method: req.method, headers, body: req.method === "POST" ? await req.text() : undefined,
      });
      // Simulate a short remaining lifetime on the phone without changing the Hub clock.
      if (url.pathname === activityPath && shortDeadline && response.ok) return Response.json({ expiresInMs: 1500 });
      if (url.pathname.endsWith("/turns") && response.ok) return Response.json({}, { status: 502 });
      return response;
    },
    websocket: {
      open(ws) {
        const socket = new WebSocket(upstream.replace("http:", "ws:") + "/ws", {
          headers: { cookie: ws.data.cookie, origin, host: new URL(origin).host, "x-forwarded-proto": "https" },
        } as unknown as string[]);
        ws.data.upstream = socket;
        socket.onopen = () => {
          handshakes++;
          ws.subscribe("fixture");
          closeStream = () => ws.close();
        };
        socket.onmessage = e => ws.send(String(e.data));
        socket.onclose = () => ws.close();
        socket.onerror = () => ws.close();
      },
      message() {},
      close(ws) { ws.data.upstream?.close(); },
    },
  });
  const origin = `https://${host}:${gateway.port}`;
  const password = setRemotePassword(dir, {
    bind: host, peer: host, origin, port: Number(new URL(upstream).port), projects: [project.id], roots: [project.root],
  });
  const harness: HarnessInfo = {
    id: "codex", label: "Codex", installed: true, executable: "/bin/true", subscription: "none",
    models: [{ id: "test-model", tier: "fast", source: "detected" }], defaultModel: "test-model", detectedAt: Date.now(),
  };
  let answer = "";
  let launches = 0;
  const executor = new HubExecutor({
    initialHarnesses: [harness], harnessProbe: async () => [harness],
    driverRegistry: new RunDriverRegistry([{
      id: "codex_app_server", canHandle: () => true,
      resolveSpawn: () => ({ command: "/bin/true", args: [], displayCommand: "test", stdioPipe: false }),
      capabilities: () => ({ nativeResume: false, steerMode: "none", tokenStreaming: true, osSandbox: "native" }),
      attach(_, options) {
        launches++;
        const { promise, resolve } = Promise.withResolvers<{ exitCode: number }>();
        void options.onElicitationRequest!({
          message: "使用哪个主题？", source: "codex_user_input",
          fields: [{ key: "theme", kind: "text", title: "主题", required: true }],
        }).then(result => { answer = String(result.content?.theme); });
        return {
          driverId: "codex_app_server", done: promise, cancel: () => resolve({ exitCode: 1 }),
          capabilities: { nativeResume: false, steerMode: "none", tokenStreaming: true },
          flush() {}, readReplyTail: () => "",
        };
      },
    }]),
  });
  const runtime = executor.getRuntimeSignalsForRoot.bind(executor);
  executor.getRuntimeSignalsForRoot = () => new Map([
    [other.id, { isRunning: true, waitingElicitationCount: 0 }],
    [task.id, { isRunning: false, waitingElicitationCount: 1 }],
  ]);
  const hub = await startMangosteenServer({
    root, hubMode: true, port: 0, executor,
  });
  handles.push(hub);
  const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
  const browser = await puppeteer.launch({
    executablePath: browserEnv!.chromePath, headless: browserEnv!.headless,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--ignore-certificate-errors"],
  });
  try {
    const page: Page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(String(e)));
    page.on("request", req => { if (req.url().includes("remote-image.invalid")) errors.push("remote image"); });
    page.setDefaultTimeout(12_000);
    const resize = async (width: number, height: number) => {
      await page.setViewport({ width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    };
    const checkLayout = async () => {
      await page.waitForFunction(() => {
        const box = document.querySelector(".remote-workspace")!.getBoundingClientRect();
        return Math.abs(box.bottom - window.visualViewport!.height - window.visualViewport!.offsetTop) < 1;
      });
      expect(await page.$$eval(".remote-workspace, .remote-scroll, .remote-actions, .remote-nav", els =>
        els.filter(el => el.scrollWidth > el.clientWidth).map(el => el.className))).toEqual([]);
      expect(await page.$$eval(".remote-workspace button", els =>
        els.filter(el => el.getBoundingClientRect().height < 44).map(el => el.outerHTML.slice(0, 100)))).toEqual([]);
    };
    await resize(390, 844);
    const link = buildTaskDeepLink(origin, project.id, task.id)!;
    const login = async () => {
      await page.waitForSelector("#login-password");
      await page.type("#login-password", password);
      await page.click('[data-testid="login-submit-btn"]');
    };
    await page.goto(link + "&from=feishu#fragment");
    await page.waitForSelector("#login-password");
    expect(requests.filter(p => p.startsWith("/api/") || p === "/ws")).toEqual(["/api/auth/status"]);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (url: string) => { document.body.dataset.copied = url; } },
      });
    });
    await page.click('[aria-label="复制任务链接"]');
    expect(await page.evaluate(() => document.body.dataset.copied)).toBe(link);
    await page.evaluate(url => history.replaceState(null, "", url), link);
    await login();
    const messages = '[data-testid="remote-messages"]';
    await page.waitForSelector(messages);
    await page.waitForFunction(() => document.body.innerText.includes("已连接"));
    await page.waitForNetworkIdle();
    expect(handshakes).toBe(1);
    expect(page.url()).toBe(link);
    expect(await page.$('[data-testid="composer-input"]')).toBeNull();
    await checkLayout();
    await screenshot(page, "task");
    await resize(844, 390);
    await checkLayout();
    await resize(390, 844);
    await checkLayout();
    expect(await page.$eval(messages, el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(requests.some(p => p.endsWith("/diff"))).toBe(false);
    await page.evaluate(() => {
      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.dispatchEvent(new Event("scroll"));
    });
    await page.waitForNetworkIdle();
    expect(reports()).toBe(0);
    await page.tap('[aria-label="查看变更"]');
    await page.waitForSelector('[data-testid="remote-files"] button');
    await page.click('[data-testid="remote-files"] button');
    await page.waitForFunction(() => document.querySelector("pre") && document.body.innerText.includes("restored"));
    await page.waitForNetworkIdle();
    expect(reports()).toBe(1); // Pointer + click and consecutive taps are coalesced.
    await screenshot(page, "diff");
    await page.click('[aria-label="关闭变更"]');
    await page.waitForSelector('[role="dialog"]', { hidden: true });
    const delta = { type: "run.delta", kind: "text", projectId: project.id, taskId: task.id, runId: "run-example" };
    gateway.publish("fixture", JSON.stringify({ ...delta, taskId: other.id, text: "FOREIGN" }));
    gateway.publish("fixture", JSON.stringify({ ...delta, text: "同步完成" }));
    await page.waitForSelector('[data-testid="remote-live"]');
    expect(await page.$eval(messages, el => el.textContent)).not.toContain("FOREIGN");
    gateway.publish("fixture", JSON.stringify({ ...delta, text: "长回复\n".repeat(55) }));
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="remote-messages"]')!;
      return el.scrollTop > 300;
    });
    await page.$eval(messages, el => { el.scrollTop = 40; el.dispatchEvent(new Event("scroll")); });
    gateway.publish("fixture", JSON.stringify({ ...delta, text: "继续更新" }));
    await page.waitForFunction(() => document.body.innerText.includes("继续更新"));
    expect(await page.$eval(messages, el => el.scrollTop)).toBe(40);
    await resize(320, 568);
    await checkLayout();
    expect(await page.$eval(messages, el => el.scrollTop)).toBe(40);
    await page.tap('[aria-label="回到最新消息"]');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="remote-messages"]')!;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    });
    await resize(390, 844);
    await checkLayout();
    await page.$eval(messages, el => { el.scrollTop = 40; el.dispatchEvent(new Event("scroll")); });
    temporaryFailure = true;
    await page.click('[aria-label="刷新"]');
    await page.waitForFunction(() => document.body.innerText.includes("同步失败"));
    expect(await page.$eval(messages, el => el.scrollTop)).toBe(40);
    temporaryFailure = false;
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.waitForFunction(() => document.body.innerText.includes("离线"));
    await appendTaskMessage(root, task.id, { role: "assistant", runId: "run-example", text: "同步完成" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => !document.querySelector('[data-testid="remote-live"]') && document.body.innerText.includes("同步完成"));
    expect(await page.$eval(messages, el => el.textContent?.match(/同步完成/g)?.length)).toBe(1);
    expect(handshakes).toBeGreaterThan(1);
    const beforeClose = handshakes;
    const beforeReports = reports();
    closeStream!();
    await page.waitForFunction(() => document.body.innerText.includes("重连中"));
    await page.waitForFunction(() => document.body.innerText.includes("已连接"));
    await page.waitForNetworkIdle();
    expect(handshakes).toBeGreaterThan(beforeClose);
    const checks = () => requests.filter(p => p === "/api/auth/status").length;
    const previousChecks = checks();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await page.waitForSelector(messages, { hidden: true });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await page.waitForSelector(messages, { visible: true });
    await page.waitForFunction(() => document.body.innerText.includes("已连接"));
    expect(checks()).toBeGreaterThan(previousChecks);
    expect(reports()).toBe(beforeReports);
    expire = true;
    await page.click('[aria-label="刷新"]');
    await page.waitForSelector("#login-password");
    expect(await page.$(messages)).toBeNull();
    expect(page.url()).toBe(link);
    const before = requests.length;
    await Bun.sleep(1200);
    expect(requests.length).toBe(before);
    expire = false;
    await login();
    await page.waitForSelector(messages);
    await page.click('[aria-label="返回"]');
    await page.waitForSelector(".remote-row");
    await checkLayout();
    await screenshot(page, "list");
    const fetched = requests.filter(p => p === "/api/tasks").length;
    await page.type('[aria-label="筛选任务"]', "主题色");
    expect(await page.$$eval(".remote-row", els => els.map(el => el.textContent))).toHaveLength(1);
    expect(await page.$eval(".remote-row", el => el.textContent)).toContain(other.title);
    await page.tap('[aria-label="清除筛选"]');
    await page.waitForFunction(() => document.querySelectorAll(".remote-row").length === 2);
    expect(requests.filter(p => p === "/api/tasks")).toHaveLength(fetched);
    await page.tap('[aria-label="任务范围"] button:last-child');
    await page.waitForFunction(() => document.body.innerText.includes("这里还没有任务"));
    await page.tap('[aria-label="任务范围"] button:first-child');
    await page.waitForSelector(".remote-row");
    await page.click('[aria-label="返回"]');
    await page.waitForFunction(() => document.body.innerText.includes("任务概览"));
    await page.waitForFunction(() => document.querySelectorAll(".remote-row").length === 3);
    const rows = await page.$$eval(".remote-row", els => els.map(el => el.textContent));
    expect(rows[0]).toContain(task.title);
    expect(rows[1]).toContain(other.title);
    await checkLayout();
    await screenshot(page, "home");
    await page.tap('[aria-label="更多选项"]');
    await page.waitForSelector('[aria-label="外观"]');
    await page.click('[aria-label="外观"] button:last-child');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
    await page.click('[aria-label="关闭选项"]');
    await page.waitForSelector('[role="dialog"]', { hidden: true });
    await screenshot(page, "home-dark");
    await page.tap('[aria-label="更多选项"]');
    await page.waitForSelector('[aria-label="外观"]');
    await page.click('[aria-label="外观"] button:first-child');
    await page.click('[aria-label="关闭选项"]');
    await page.waitForSelector('[role="dialog"]', { hidden: true });
    await page.click(".remote-row");
    await page.waitForSelector(messages);
    expect(page.url()).toBe(link);
    await page.goBack();
    await page.waitForFunction(() => document.body.innerText.includes("任务概览"));
    await page.goto(origin + "/?project=unknown&task=" + task.id);
    await page.waitForSelector('[role="alert"]');
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(task.title);
    expect(requests.some(p => p.includes("/activate") || p.includes("/turns"))).toBe(false);
    expect(requests.some(p => p.includes("/MangosteenShell-"))).toBe(false);
    expect(errors).toEqual([]);
    await page.click('[aria-label="更多选项"]');
    await page.click('[aria-label="退出登录"]');
    await page.waitForSelector("#login-password");

    // Only the isolated test repository receives a grant. Discard the accepted POST
    // response at the proxy, then reload and recover through the GET receipt.
    executor.getRuntimeSignalsForRoot = runtime;
    await createTaskWorktree(root, other.id);
    configureRemoteGrant(dir, project.id, {
      project: project.id, stop: true, answer: true, turn: { uid: process.getuid!(), model: "test-model" },
    });
    await Bun.sleep(1250);
    await page.goto(buildTaskDeepLink(origin, project.id, other.id)!);
    await login();
    const actions = 'section[aria-label="任务操作"]';
    const clickAction = async (label: string) => {
      await page.waitForFunction((sel, text) => [...document.querySelectorAll<HTMLButtonElement>(sel + " button")]
        .some(b => b.innerText.includes(text) && !b.matches(":disabled")), {}, actions, label);
      await page.evaluate((sel, text) => [...document.querySelectorAll<HTMLButtonElement>(sel + " button")]
        .find(b => b.innerText.includes(text))!.click(), actions, label);
    };
    await page.waitForSelector(actions + " textarea:enabled");
    await page.type(actions + " textarea", "检查主题色");
    await checkLayout();
    await screenshot(page, "send");
    // Simulate a keyboard that pans the visual viewport but leaves innerHeight unchanged.
    await page.evaluate(() => {
      const view = window.visualViewport!;
      Object.defineProperties(view, {
        height: { configurable: true, value: 410 }, offsetTop: { configurable: true, value: 48 },
      });
      view.dispatchEvent(new Event("resize"));
    });
    await checkLayout();
    expect(await page.$eval(actions + " button[type=submit]", el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(458);
    await page.evaluate(() => {
      const view = window.visualViewport!;
      Reflect.deleteProperty(view, "height");
      Reflect.deleteProperty(view, "offsetTop");
      view.dispatchEvent(new Event("scroll"));
    });
    await checkLayout();
    await resize(320, 568);
    await checkLayout();
    expect(await page.$eval(actions + " textarea", el => (el as HTMLTextAreaElement).value)).toBe("检查主题色");
    await resize(390, 844);
    await checkLayout();
    await clickAction("发送");
    await page.waitForFunction(() => document.body.innerText.includes("结果待确认"));
    await page.reload();
    await clickAction("查询结果");
    await page.waitForFunction(() => document.body.innerText.includes("已接受"));
    expect(launches).toBe(1);
    expect(requests.filter(p => p.endsWith("/turns"))).toHaveLength(1);
    await page.waitForSelector(actions + " input:enabled");
    await page.type(actions + " input", "dark");
    await checkLayout();
    await screenshot(page, "answer");
    await resize(844, 390);
    await checkLayout();
    await page.$eval(actions + " button[type=submit]", el => el.scrollIntoView({ block: "nearest" }));
    expect(await page.$eval(actions + " button[type=submit]", el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(390);
    await resize(390, 844);
    await checkLayout();
    await clickAction("提交回答");
    await page.waitForFunction(() => !document.body.innerText.includes("提交回答") && document.body.innerText.includes("已接受"));
    expect(answer).toBe("dark");
    page.once("dialog", dialog => void dialog.accept());
    await clickAction("停止运行");
    await page.waitForFunction(() => document.querySelector('section[aria-label="任务操作"] textarea:enabled'));
    expect(executor.listActiveRuns(root)).toHaveLength(0);

    // A visible disconnected page must not keep showing cached content past its
    // deadline. A fresh server check (e.g. another tab stayed active) may unlock it.
    await page.reload();
    await page.waitForSelector(actions + " textarea:enabled");
    await page.waitForNetworkIdle();
    const beforeInput = reports();
    shortDeadline = true;
    await page.focus(actions + " textarea");
    const reported = page.waitForResponse(res => res.url().endsWith(activityPath) && res.status() === 200);
    await page.keyboard.type("hello");
    await reported;
    expect(reports()).toBe(beforeInput + 1);
    await page.setOfflineMode(true);
    await page.waitForFunction(() => document.body.innerText.includes("离线"));
    await page.waitForSelector(messages, { hidden: true });
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(other.title);
    const beforeResume = checks();
    shortDeadline = false;
    await page.setOfflineMode(false);
    await page.waitForSelector(messages, { visible: true });
    await page.waitForFunction(() => document.body.innerText.includes("已连接"));
    expect(checks()).toBeGreaterThan(beforeResume);
    expect(reports()).toBe(beforeInput + 1);
    // Keep the page in the foreground through five actual WS reconnects.
    // Advance both clocks so retry backoff sees a full socket lifetime each time.
    const start = Date.now();
    for (let minute = 5; minute <= 30; minute += 5) {
      const time = start + minute * 60_000;
      const previous = handshakes;
      const reads = () => requests.filter(path => path === "/api/tasks/" + other.id).length;
      const before = reads();
      await page.evaluate(at => { Date.now = () => at; }, time);
      setSystemTime(new Date(time));
      if (minute === 30) {
        await page.waitForSelector("#login-password");
        expect(await page.$(messages)).toBeNull();
      } else {
        await page.waitForFunction(() => document.body.innerText.includes("重连中"));
        await page.waitForFunction(() => document.body.innerText.includes("已连接"));
        await page.waitForNetworkIdle({ idleTime: 200 });
        expect(handshakes).toBeGreaterThan(previous);
        expect(reads()).toBeGreaterThan(before);
      }
      expect(reports()).toBe(beforeInput + 1);
    }
    expect(errors).toEqual([]);
  } finally {
    setSystemTime();
    await browser.close();
    await gateway.stop(true);
  }
}, 75_000);
