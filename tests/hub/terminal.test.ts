import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, initProject } from "../../src/core/engine.ts";
import {
  TerminalManager,
  TerminalRingBuffer,
  validateTerminalDimensions,
} from "../../src/hub/terminal.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const managers: TerminalManager[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-term-test-"));
  tempDirs.push(dir);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# TermTest\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (managers.length > 0) managers.pop()!.closeAll();
  while (handles.length > 0) handles.pop()!.stop();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M5 TerminalRingBuffer & TerminalManager", () => {
  test("ring buffer preserves UTF-16 surrogate pairs and tracks monotonic cursor", () => {
    const ring = new TerminalRingBuffer(10);
    // Emoji 🚀 is 2 UTF-16 code units; fill past 10 chars so cut lands mid-surrogate
    ring.append("12345");
    ring.append("🚀abcde"); // total 12 -> cut=2 -> fine; now push so cut lands on low surrogate
    const r2 = new TerminalRingBuffer(6);
    const c1 = r2.append("12345");
    const c2 = r2.append("🚀xyz"); // length 10, maxChars 6 -> cut=4 -> charAt(4)='5', charAt(5)=high, charAt(6)=low
    expect(c2).toBe(10);
    expect(r2.replaySince(c1).data).toBe("🚀xyz");

    // Force cut directly onto low surrogate
    const r3 = new TerminalRingBuffer(5);
    r3.append("1234🚀xyz"); // len 9 -> cut=4 (high surrogate), next test cut=5 (low surrogate)
    const r4 = new TerminalRingBuffer(4);
    r4.append("1234🚀xyz"); // len 9 -> cut=5 -> charAt(5) is low surrogate!
    const snap = r4.replaySince();
    const firstCode = snap.data.charCodeAt(0);
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true);
    expect(snap.data).toBe("xyz");
    expect(snap.truncated).toBe(true);
  });

  test("validates terminal dimensions and input size ceiling", () => {
    expect(validateTerminalDimensions(120, 40)).toEqual({ cols: 120, rows: 40 });
    expect(() => validateTerminalDimensions(0, 24)).toThrow();
    expect(() => validateTerminalDimensions(80, 501)).toThrow();
  });

  test("spawns PTY in task cwd, echoes output, reuses session, and cleans up on closeByTask", async () => {
    const dir = makeTempGitRepo();
    const mgr = new TerminalManager();
    managers.push(mgr);

    const session = mgr.createOrGet({
      projectRoot: dir,
      taskId: "task-term001",
      cwd: dir,
      cols: 80,
      rows: 24,
      shell: "/bin/sh",
    });
    expect(session.status).toBe("running");

    const reused = mgr.createOrGet({
      projectRoot: dir,
      taskId: "task-term001",
      cwd: dir,
      reuseExisting: true,
      shell: "/bin/sh",
    });
    expect(reused.id).toBe(session.id);

    let collected = "";
    const unsub = mgr.subscribe(session.id, (ev) => {
      if (ev.type === "output") collected += ev.data;
    });

    mgr.write(session.id, "echo TERM_MGR_OK\n");
    const deadline = Date.now() + 5_000;
    while (!collected.includes("TERM_MGR_OK") && Date.now() < deadline) {
      await Bun.sleep(30);
    }
    unsub();
    expect(collected).toContain("TERM_MGR_OK");

    // Reject oversized input (> 1 MiB)
    expect(() => mgr.write(session.id, "a".repeat(1024 * 1024 + 10))).toThrow();

    // Replay returns scrollback including marker
    const replay = mgr.replay(session.id);
    expect(replay?.data).toContain("TERM_MGR_OK");

    // closeByTask cleans up cleanly
    expect(mgr.closeByTask(dir, "task-term001")).toBe(1);
    expect(mgr.listByTask(dir, "task-term001")).toHaveLength(0);
  });

  test("server REST & /ws/terminal allow loopback, block cross-origin, and serve /xterm.css", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "TermApiTest" });
    const task = await createTask(repoRoot, { title: "Terminal API Task" });
    await createTaskWorktree(repoRoot, task.id);

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
    });
    handles.push(server);

    // /xterm.css is served lazily with text/css
    const cssRes = await fetch(`${server.url}/xterm.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    // Cross-origin POST to terminals is blocked with 403
    const evilRest = await fetch(`${server.url}/api/tasks/${task.id}/terminals`, {
      method: "POST",
      headers: {
        Origin: "http://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    expect(evilRest.status).toBe(403);

    // Same-origin / loopback POST creates terminal in worktree
    const createRes = await fetch(`${server.url}/api/tasks/${task.id}/terminals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    expect(createRes.status).toBe(201);
    const { terminal } = (await createRes.json()) as { terminal: { id: string; cwd: string } };
    expect(terminal.id).toMatch(/^term-/);

    // Cross-origin WebSocket upgrade to /ws/terminal is rejected with 403
    const evilWsHttp = await fetch(`${server.url}/ws/terminal?termId=${terminal.id}`, {
      headers: { Origin: "http://evil.example" },
    });
    expect(evilWsHttp.status).toBe(403);

    // Loopback WebSocket attaches, receives replay, executes command, receives output
    const wsUrl = `${server.url.replace("http://", "ws://")}/ws/terminal?termId=${terminal.id}`;
    const received = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let acc = "";
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timeout waiting for PTY output, got: ${acc}`));
      }, 6_000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: string };
        if (msg.type === "replay") {
          ws.send(JSON.stringify({ type: "input", data: "echo WS_PTY_HELLO\n" }));
        } else if (msg.type === "output" && msg.data) {
          acc += msg.data;
          if (acc.includes("WS_PTY_HELLO")) {
            clearTimeout(timer);
            ws.close();
            resolve(acc);
          }
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WebSocket error"));
      };
    });
    expect(received).toContain("WS_PTY_HELLO");

    // Closing terminal via DELETE cleans up
    const delRes = await fetch(`${server.url}/api/tasks/${task.id}/terminals/${terminal.id}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { closed: boolean }).closed).toBe(true);
  });
});
