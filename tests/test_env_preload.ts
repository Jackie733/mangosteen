import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Automatic test isolation guard: whenever `bun test` runs outside a worker that already
 * provisioned an isolated hub directory (`MANGOSTEEN_TEST_ISOLATED_HUB=1`), ALWAYS redirect
 * `MANGOSTEEN_HUB_DIR` to a fresh temporary directory — even if the invoking shell inherited
 * a live production `MANGOSTEEN_HUB_DIR` (e.g. an agent running `bun test` inside Mangosteen).
 */
if (process.env.MANGOSTEEN_TEST_ISOLATED_HUB !== "1" && process.env.MANGOSTEEN_TEST_ALLOW_REAL_HUB_DIR !== "1") {
  const isolatedHubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-bun-test-hub-"));
  process.env.MANGOSTEEN_HUB_DIR = isolatedHubDir;
  process.env.MANGOSTEEN_TEST_ISOLATED_HUB = "1";
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedHubDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  });
}
