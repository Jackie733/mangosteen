import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildTaskDeepLink } from "../../src/hub/notifications.ts";
import { registerHubProject, resolveHubDir } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { setRemotePassword } from "../../src/server/remote_config.ts";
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
      return fetch(upstream + url.pathname + url.search, {
        method: req.method, headers, body: req.method === "POST" ? await req.text() : undefined,
      });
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
  const executor = new HubExecutor({ harnessProbe: async () => [] });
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
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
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
    await screenshot(page, "task");
    expect(await page.$eval(messages, el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(requests.some(p => p.endsWith("/diff"))).toBe(false);
    await page.click('[aria-haspopup="dialog"]');
    await page.waitForSelector('[data-testid="remote-files"] button');
    await page.click('[data-testid="remote-files"] button');
    await page.waitForFunction(() => document.querySelector("pre") && document.body.innerText.includes("restored"));
    await page.waitForNetworkIdle();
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
    await screenshot(page, "list");
    await page.click('[aria-label="返回"]');
    await page.waitForFunction(() => document.body.innerText.includes("任务概览"));
    await page.waitForFunction(() => document.querySelectorAll(".remote-row").length === 3);
    const rows = await page.$$eval(".remote-row", els => els.map(el => el.textContent));
    expect(rows[0]).toContain(task.title);
    expect(rows[1]).toContain(other.title);
    await screenshot(page, "home");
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
    await page.click('[aria-label="退出登录"]');
    await page.waitForSelector("#login-password");
  } finally {
    await browser.close();
    await gateway.stop(true);
  }
}, 45_000);
