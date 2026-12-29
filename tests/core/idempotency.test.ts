import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hashIdempotencyRequest, IdempotencyStore } from "../../src/core/idempotency.ts";

const tempDirs: string[] = [];

function makeTempPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-idemp-"));
  tempDirs.push(dir);
  return path.join(dir, "mobile_idempotency.json");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("IdempotencyStore", () => {
  test("deduplicates replays, rejects payload mismatch, handles in-progress and persistence", () => {
    const filePath = makeTempPath();
    let now = 1_700_000_000_000;
    const store = new IdempotencyStore({ persistPath: filePath, ttlMs: 60_000, now: () => now });

    const hashA = hashIdempotencyRequest("POST", "/v1/projects/p1/tasks/task-1/turns", { text: "hello", mode: "auto" });
    const hashASameKeyOrderDiff = hashIdempotencyRequest("POST", "/v1/projects/p1/tasks/task-1/turns", {
      mode: "auto",
      text: "hello",
    });
    expect(hashA).toBe(hashASameKeyOrderDiff);

    const hashB = hashIdempotencyRequest("POST", "/v1/projects/p1/tasks/task-1/turns", { text: "other", mode: "auto" });

    expect(store.begin("mob-1", "req-00000001", hashA)).toEqual({ kind: "acquired" });
    expect(store.begin("mob-1", "req-00000001", hashA)).toEqual({ kind: "in_progress" });
    expect(store.begin("mob-1", "req-00000001", hashB)).toEqual({ kind: "payload_mismatch" });

    store.complete("mob-1", "req-00000001", 201, { runId: "run-42" });

    const replay = store.begin("mob-1", "req-00000001", hashA);
    expect(replay.kind).toBe("replay");
    if (replay.kind === "replay") {
      expect(replay.status).toBe(201);
      expect(replay.body).toEqual({ runId: "run-42" });
    }

    // Separate client with same key stays isolated
    expect(store.begin("mob-2", "req-00000001", hashB)).toEqual({ kind: "acquired" });
    store.abort("mob-2", "req-00000001");
    expect(store.lookup("mob-2", "req-00000001")).toBeNull();

    // Reload from disk preserves completed receipts
    const reloaded = new IdempotencyStore({ persistPath: filePath, ttlMs: 60_000, now: () => now });
    expect(reloaded.lookup("mob-1", "req-00000001")?.body).toEqual({ runId: "run-42" });

    // Expiry evicts old entries
    now += 120_000;
    expect(reloaded.lookup("mob-1", "req-00000001")).toBeNull();
  });
});
