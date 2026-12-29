import { describe, expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { GENERAL_WORKSPACE_ID } from "../../src/core/types.ts";
import {
  createNodeExportEventFilter,
  createUiScopeFilter,
  RuntimeEventBus,
  STREAM_BATCH_MS,
  type RuntimeEventPayload,
  type RuntimeEventSource,
} from "../../src/server/event_bus.ts";

describe("RuntimeEventBus", () => {
  test("exports 32ms default stream batch interval", () => {
    expect(STREAM_BATCH_MS).toBe(32);
  });

  test("delivers batched run.delta and run.log to outbound node subscriber even with ZERO UI sockets", async () => {
    const bus = new RuntimeEventBus({
      resolveProjectIdByRoot: (root) => (root === "/repo/demo" ? "demo-1234" : undefined),
      isGeneralWorkspaceRoot: (root) => root === "/hub/general",
      streamBatchMs: 20,
    });

    const received: Array<{ event: RuntimeEventPayload; source: RuntimeEventSource }> = [];
    // Only the outbound node export subscriber is registered (zero UI subscribers!).
    const unsub = bus.subscribe(createNodeExportEventFilter(), (event, source) => {
      received.push({ event, source });
    });

    expect(bus.subscriberCount).toBe(1);

    bus.publish({ type: "run.delta", runId: "run-1", root: "/repo/demo", text: "Hello " });
    bus.publish({ type: "run.delta", runId: "run-1", root: "/repo/demo", text: "world!" });
    bus.publish({ type: "run.log", runId: "run-1", kind: "stderr", root: "/repo/demo", chunk: "line1\n" });
    bus.publish({ type: "run.log", runId: "run-1", kind: "stderr", root: "/repo/demo", chunk: "line2\n" });

    // Still buffered before batch window expires.
    expect(received).toHaveLength(0);

    await delay(45);

    expect(received).toHaveLength(2);
    expect(received[0]?.source).toBe("local");
    expect(received[0]?.event).toMatchObject({
      type: "run.delta",
      runId: "run-1",
      projectId: "demo-1234",
      text: "Hello world!",
    });
    expect(typeof received[0]?.event.at).toBe("number");

    expect(received[1]?.event).toMatchObject({
      type: "run.log",
      runId: "run-1",
      kind: "stderr",
      projectId: "demo-1234",
      chunk: "line1\nline2\n",
    });

    unsub();
    expect(bus.subscriberCount).toBe(0);
    bus.dispose();
  });

  test("flushes buffered stream events before discrete events to preserve causal ordering", () => {
    const bus = new RuntimeEventBus({ streamBatchMs: 500 });
    const types: Array<{ type: unknown; text?: unknown }> = [];
    bus.subscribe(null, (event) => {
      types.push({ type: event.type, text: event.text });
    });

    bus.publish({ type: "run.delta", runId: "run-1", text: "part-1 " });
    bus.publish({ type: "run.delta", runId: "run-1", text: "part-2" });
    bus.publish({ type: "run.ended", runId: "run-1", status: "succeeded" });

    expect(types).toEqual([
      { type: "run.delta", text: "part-1 part-2" },
      { type: "run.ended", text: undefined },
    ]);

    bus.dispose();
  });

  test("coalesces streams per (source, type, runId, kind) so local and node streams never collide", () => {
    const bus = new RuntimeEventBus({ streamBatchMs: 500 });
    const allReceived: Array<{ source: RuntimeEventSource; event: RuntimeEventPayload }> = [];
    const localOnly: Array<{ source: RuntimeEventSource; event: RuntimeEventPayload }> = [];

    bus.subscribe(createUiScopeFilter("all"), (event, source) => {
      allReceived.push({ source, event });
    });
    bus.subscribe(createUiScopeFilter("local"), (event, source) => {
      localOnly.push({ source, event });
    });

    // Same runId + same kind across local and node sources must stay separate!
    bus.publish({ type: "run.delta", runId: "run-shared", kind: "text", text: "L1-" }, "local");
    bus.publish(
      { type: "run.delta", runId: "run-shared", kind: "text", nodeId: "wsl", text: "N1-" },
      "node",
    );
    bus.publish({ type: "run.delta", runId: "run-shared", kind: "text", text: "L2" }, "local");
    bus.publish(
      { type: "run.delta", runId: "run-shared", kind: "text", nodeId: "wsl", text: "N2" },
      "node",
    );
    // Different kind on local must also stay separate.
    bus.publish({ type: "run.delta", runId: "run-shared", kind: "thinking", text: "T1" }, "local");

    bus.flush();

    expect(allReceived).toHaveLength(3);
    expect(allReceived[0]).toMatchObject({ source: "local", event: { kind: "text", text: "L1-L2" } });
    expect(allReceived[1]).toMatchObject({ source: "node", event: { kind: "text", nodeId: "wsl", text: "N1-N2" } });
    expect(allReceived[2]).toMatchObject({ source: "local", event: { kind: "thinking", text: "T1" } });

    // scope=local UI subscriber must ONLY receive local events, never node events.
    expect(localOnly).toHaveLength(2);
    expect(localOnly.every((item) => item.source === "local")).toBe(true);
    expect(localOnly.map((item) => item.event.text)).toEqual(["L1-L2", "T1"]);

    bus.dispose();
  });

  test("enforces scope=local and outbound node-export filters while preserving previewState and previewPort", () => {
    const bus = new RuntimeEventBus({
      resolveProjectIdByRoot: (root) => {
        if (root === "/repo/app") return "app-1";
        if (root === "/hub/general") return GENERAL_WORKSPACE_ID;
        return undefined;
      },
      isGeneralWorkspaceRoot: (root) => root === "/hub/general",
      streamBatchMs: 500,
    });

    const localUi: RuntimeEventPayload[] = [];
    const outboundTunnel: RuntimeEventPayload[] = [];

    bus.subscribe(createUiScopeFilter("local"), (event) => localUi.push(event));
    bus.subscribe(createNodeExportEventFilter(), (event) => outboundTunnel.push(event));

    // 1. Local preview event: must reach BOTH and preserve previewState + previewPort.
    bus.publish(
      {
        type: "task.updated",
        reason: "preview.updated",
        root: "/repo/app",
        taskId: "task-1",
        previewState: "running",
        previewPort: 5173,
      },
      "local",
    );

    // 2. Local general workspace event (resolved via root -> __general__):
    // reaches local UI, EXCLUDED from outbound node tunnel.
    bus.publish(
      {
        type: "task.updated",
        root: "/hub/general",
        taskId: "task-gen-1",
      },
      "local",
    );

    // 3. Explicit __general__ projectId event:
    // reaches local UI, EXCLUDED from outbound node tunnel.
    bus.publish(
      {
        type: "elicitation.pending",
        projectId: GENERAL_WORKSPACE_ID,
        item: { projectId: GENERAL_WORKSPACE_ID, taskId: "task-gen-2" },
      },
      "local",
    );

    // 4. Remote node event (source === "node"): excluded from BOTH local UI and outbound tunnel.
    bus.publish(
      {
        type: "task.updated",
        projectId: "wsl::demo",
        nodeId: "wsl",
        taskId: "task-r1",
      },
      "node",
    );

    // 5. Local hub event referencing a remote node (e.g. node.added / node.offline):
    // excluded from BOTH scope=local UI and outbound tunnel.
    bus.publish(
      {
        type: "hub.updated",
        reason: "node.added",
        nodeId: "wsl",
      },
      "local",
    );

    // 6. Local event with remote scoped projectId: excluded from BOTH.
    bus.publish(
      {
        type: "task.updated",
        projectId: "wsl::demo",
        taskId: "task-r2",
      },
      "local",
    );

    expect(localUi).toHaveLength(3);
    expect(localUi[0]).toMatchObject({
      type: "task.updated",
      reason: "preview.updated",
      projectId: "app-1",
      previewState: "running",
      previewPort: 5173,
    });
    expect(localUi[1]).toMatchObject({ projectId: GENERAL_WORKSPACE_ID, taskId: "task-gen-1" });
    expect(localUi[2]).toMatchObject({ type: "elicitation.pending", projectId: GENERAL_WORKSPACE_ID });

    expect(outboundTunnel).toHaveLength(1);
    expect(outboundTunnel[0]).toMatchObject({
      type: "task.updated",
      reason: "preview.updated",
      projectId: "app-1",
      taskId: "task-1",
      previewState: "running",
      previewPort: 5173,
    });

    bus.dispose();
  });

  test("drops events only when subscribers.size === 0 and isolates subscriber errors", () => {
    const errors: unknown[] = [];
    const bus = new RuntimeEventBus({
      streamBatchMs: 500,
      onSubscriberError: (err) => errors.push(err),
    });

    // Zero subscribers: publish drops immediately.
    bus.publish({ type: "run.delta", runId: "r-dropped", text: "ignored" });

    const goodEvents: RuntimeEventPayload[] = [];
    const unsubBad = bus.subscribe(null, () => {
      throw new Error("boom");
    });
    const unsubGood = bus.subscribe(null, (event) => {
      goodEvents.push(event);
    });

    // Flush now must NOT deliver anything published while subscribers.size === 0.
    bus.flush();
    expect(goodEvents).toHaveLength(0);

    // Subscriber error must not prevent other subscribers from receiving the event.
    bus.publish({ type: "task.updated", taskId: "task-ok" });
    expect(errors).toHaveLength(1);
    expect(goodEvents).toHaveLength(1);
    expect(goodEvents[0]?.taskId).toBe("task-ok");

    // Buffer a stream event, then remove all subscribers -> pending buffer is cleared.
    bus.publish({ type: "run.delta", runId: "r-2", text: "pending" });
    unsubBad();
    unsubGood();
    expect(bus.subscriberCount).toBe(0);

    const lateEvents: RuntimeEventPayload[] = [];
    bus.subscribe(null, (event) => lateEvents.push(event));
    bus.flush();
    expect(lateEvents).toHaveLength(0);

    // Dispose drops everything and prevents further delivery.
    bus.dispose();
    expect(bus.subscriberCount).toBe(0);
    bus.publish({ type: "task.updated", taskId: "after-dispose" });
    expect(lateEvents).toHaveLength(0);
  });

  test("does not resolve local projectId for remote node events carrying a matching local root path", () => {
    const bus = new RuntimeEventBus({
      resolveProjectIdByRoot: (root) => (root === "/home/dev/demo" ? "local-demo" : undefined),
    });
    const received: RuntimeEventPayload[] = [];
    bus.subscribe(createUiScopeFilter("all"), (event) => received.push(event));

    bus.publish({ type: "task.updated", root: "/home/dev/demo", nodeId: "wsl" }, "node");
    expect(received).toHaveLength(1);
    expect(received[0]?.projectId).toBeUndefined();

    bus.dispose();
  });
});
