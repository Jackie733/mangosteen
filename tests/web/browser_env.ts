import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface TestBrowserEnvironment {
  chromePath: string;
  puppeteerPath: string;
  headless: true | "shell";
}

function findChromeExecutable(): string | null {
  const envOverride = process.env.MANGOSTEEN_CHROME_PATH?.trim() || process.env.CHROME_PATH?.trim();
  if (envOverride && fs.existsSync(envOverride)) return envOverride;

  // Check Playwright cache
  const pwRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(pwRoot)) {
    try {
      for (const entry of fs.readdirSync(pwRoot).sort().reverse()) {
        if (!entry.startsWith("chromium")) continue;
        const candidates = [
          path.join(pwRoot, entry, "chrome-linux", "chrome"),
          path.join(pwRoot, entry, "chrome-linux64", "chrome"),
          path.join(pwRoot, entry, "chrome-linux", "headless_shell"),
          path.join(pwRoot, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        ];
        for (const c of candidates) {
          if (fs.existsSync(c)) return c;
        }
      }
    } catch {
      // Ignore cache scan error.
    }
  }

  for (const bin of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    try {
      const resolved = execFileSync("which", [bin], { stdio: ["ignore", "pipe", "ignore"] }).toString("utf8").trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // Next candidate.
    }
  }
  return null;
}

export function resolveTestBrowser(): TestBrowserEnvironment | null {
  const chromePath = findChromeExecutable();
  if (!chromePath) return null;
  let puppeteerPath: string;
  try {
    puppeteerPath = require.resolve("puppeteer-core");
  } catch {
    return null;
  }
  const headless = path.basename(chromePath).includes("headless") ? ("shell" as const) : true;
  return { chromePath, puppeteerPath, headless };
}
