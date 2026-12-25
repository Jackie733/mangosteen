import { describe, expect, it } from "bun:test";
import {
  probeNodeHealth,
  waitForNodeRestartHealth,
  type NodeHealthSnapshot,
} from "../../src/web/components/mangosteen/NodesSettingsSection.tsx";

describe("node restart health polling", () => {
  it("aborts hung health probes within the remaining deadline instead of overrunning", async () => {
    let abortCount = 0;
    const hungFetch = (_nodeId: string, signal?: AbortSignal) =>
      new Promise<NodeHealthSnapshot>((_resolve, reject) => {
        const onAbort = () => {
          abortCount++;
          reject(new Error("aborted"));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });

    const startedAt = Date.now();
    const res = await waitForNodeRestartHealth("wsl", {
      previousPid: 1001,
      timeoutMs: 120,
      initialDelayMs: 10,
      pollIntervalMs: 20,
      probeTimeoutMs: 500,
      fetchHealth: hungFetch,
    });
    const elapsed = Date.now() - startedAt;

    expect(res).toEqual({ reconnected: false, health: null });
    expect(abortCount).toBeGreaterThanOrEqual(1);
    expect(elapsed).toBeLessThan(350);
  });

  it("ignores old PID responses and only resolves when a new PID comes online", async () => {
    const sequence: Array<NodeHealthSnapshot | "fail"> = [
      { ok: true, serverPid: 1001, version: "1.0.0", commit: "aaa1111" },
      "fail",
      { ok: true, serverPid: 2002, version: "1.0.0", commit: "bbb2222" },
    ];
    let idx = 0;
    let observedDownCalls = 0;

    const res = await waitForNodeRestartHealth("wsl", {
      previousPid: 1001,
      timeoutMs: 2_000,
      initialDelayMs: 0,
      pollIntervalMs: 10,
      probeTimeoutMs: 100,
      onObservedDown: () => {
        observedDownCalls++;
      },
      fetchHealth: async () => {
        const item = sequence[Math.min(idx++, sequence.length - 1)]!;
        if (item === "fail") throw new Error("node offline");
        return item;
      },
    });

    expect(observedDownCalls).toBe(1);
    expect(res.reconnected).toBe(true);
    expect(res.health?.serverPid).toBe(2002);
    expect(res.health?.commit).toBe("bbb2222");
  });

  it("probeNodeHealth aborts a stalled preflight request quickly and returns null", async () => {
    let aborted = false;
    const startedAt = Date.now();
    const health = await probeNodeHealth("wsl", 40, (_id, signal) =>
      new Promise<NodeHealthSnapshot>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
    );
    expect(health).toBeNull();
    expect(aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(200);
  });
});
