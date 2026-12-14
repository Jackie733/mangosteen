import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createWebAssets } from "../../src/server/web_assets.ts";

const dirs: string[] = [];

function makeWebDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-web-assets-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body><div id='root'></div></body></html>");
  fs.writeFileSync(path.join(dir, "styles.css"), "body { margin: 0; }\n");
  fs.writeFileSync(path.join(dir, "app.ts"), "document.body.dataset.ready = \"1\";\n");
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("REQ-034 前端 Bundle 重建广播开关", () => {
  test("broadcast: false 静默重建且不广播，手动重建仍立即广播", async () => {
    const events: Array<Record<string, unknown>> = [];
    const assets = await createWebAssets(makeWebDir(), true, (event) => events.push(event));

    const silent = await assets.reloadWebBundle({ broadcast: false });
    expect(silent).toEqual({ reloaded: true });
    expect(events.filter((event) => event.type === "mangosteen.reload_ui")).toHaveLength(0);

    const manual = await assets.reloadWebBundle({ manual: true });
    expect(manual).toEqual({ reloaded: true });
    const reloadEvents = events.filter((event) => event.type === "mangosteen.reload_ui");
    expect(reloadEvents).toHaveLength(1);
    expect(reloadEvents[0]?.manual).toBe(true);
  });
});
