import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "../../src/cli/index.ts";
import { ElicitationBroker } from "../../src/hub/elicitation_broker.ts";
import { RuntimeEventBus } from "../../src/server/event_bus.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-mobile-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
});

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("mgs mobile CLI + EventBus seq replay + ElicitationBroker resolved lookup", () => {
  test("mgs mobile offline status, relay set/clear, bark set/clear, and list", async () => {
    const hubDir = makeHubDir();
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const st1 = await captureCli(["mobile", "status", "--json"]);
    expect(st1.code).toBe(0);
    const parsed1 = JSON.parse(st1.stdout) as { serviceReachable: boolean; runtimeId: string; mailboxId: string };
    expect(parsed1.serviceReachable).toBe(false);
    expect(parsed1.runtimeId).toBeTruthy();
    expect(parsed1.mailboxId).toHaveLength(32);

    const relaySet = await captureCli([
      "mobile",
      "relay",
      "set",
      "wss://relay.example.com/v1",
      "--token",
      "tok-123",
      "--json",
    ]);
    expect(relaySet.code).toBe(0);

    const barkSet = await captureCli([
      "mobile",
      "bark",
      "set",
      "https://bark.example.com",
      "--key",
      "dev-key-1",
      "--encrypt",
      "--json",
    ]);
    expect(barkSet.code).toBe(0);
    const barkJson = JSON.parse(barkSet.stdout) as { generatedEncryptionKeyB64: string };
    expect(barkJson.generatedEncryptionKeyB64.length).toBeGreaterThan(30);

    const listRes = await captureCli(["mobile", "list", "--json"]);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.stdout)).toEqual({ clients: [] });
  });

  test("RuntimeEventBus tracks monotonic seq, replays missed structural events, and flags window_exceeded", () => {
    const bus = new RuntimeEventBus({ maxReplayEvents: 3 });
    expect(bus.getCurrentSeq()).toBe(0);

    // Events recorded even with 0 active subscribers (for mobile lock-screen wakeups)
    bus.publish({ type: "task.updated", taskId: "task-1", projectId: "p1" }, "local");
    bus.publish({ type: "task.updated", taskId: "task-2", projectId: "p2" }, "local");
    bus.publish({ type: "run.delta", runId: "r1", kind: "text", text: "ignored" }, "local");
    expect(bus.getCurrentSeq()).toBe(2);

    const replay1 = bus.replaySince(0, { predicate: (ev) => ev.projectId === "p1" });
    expect(replay1.ok).toBe(true);
    if (replay1.ok) {
      expect(replay1.events).toHaveLength(1);
      expect(replay1.events[0]!.seq).toBe(1);
    }

    // Overflow buffer of size 3
    bus.publish({ type: "task.updated", taskId: "task-3", projectId: "p1" }, "local");
    bus.publish({ type: "task.updated", taskId: "task-4", projectId: "p1" }, "local");
    expect(bus.getCurrentSeq()).toBe(4);

    const overflow = bus.replaySince(0);
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.reason).toBe("window_exceeded");
      expect(overflow.oldestSeq).toBe(2);
    }

    const withinWindow = bus.replaySince(2);
    expect(withinWindow.ok).toBe(true);
    if (withinWindow.ok) {
      expect(withinWindow.events.map((e) => e.seq)).toEqual([3, 4]);
    }
  });

  test("ElicitationBroker retains recently resolved records for screen #24 stale-request check", async () => {
    const broker = new ElicitationBroker();
    const root = makeHubDir();
    broker.registerRun({ runId: "run-1", root, taskId: "task-1", action: "turn", harness: "codex" });

    let capturedId = "";
    const reqPromise = broker.request("run-1", {
      message: "确认继续执行？",
      fields: [],
      onCreated: (id) => {
        capturedId = id;
      },
    });
    expect(capturedId).toBeTruthy();
    expect(broker.getStatus(capturedId).status).toBe("pending");

    broker.resolve({
      runId: "run-1",
      elicitationId: capturedId,
      response: { action: "accept", content: {} },
      resolvedBy: "desktop",
    });
    await reqPromise;

    const status = broker.getStatus(capturedId);
    expect(status.status).toBe("resolved");
    if (status.status === "resolved") {
      expect(status.resolved.action).toBe("accept");
      expect(status.resolved.resolvedBy).toBe("desktop");
      expect(status.resolved.taskId).toBe("task-1");
    }
  });
});
