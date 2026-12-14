import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PreviewManager } from "../../src/hub/preview.ts";

const tempDirs: string[] = [];
const managers: PreviewManager[] = [];

afterEach(() => {
  while (managers.length > 0) managers.pop()!.stopAll();
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("Mangosteen v7 PreviewManager", () => {
  test("starts a sandbox preview server on an allocated port and stops cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-preview-"));
    tempDirs.push(dir);
    const manager = new PreviewManager();
    managers.push(manager);

    const cmd = `bun -e 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("ok") });'`;
    const started = await manager.startPreview({
      projectRoot: dir,
      taskId: "task-abc123",
      codeRoot: dir,
      command: cmd,
      readyTimeoutMs: 8000,
    });

    expect(started.state).toBe("running");
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const resp = await fetch(started.url!);
    expect(await resp.text()).toBe("ok");

    const stopped = manager.stopPreview(dir, "task-abc123", "manual");
    expect(stopped.preview.state).toBe("stopped");
  });
});
