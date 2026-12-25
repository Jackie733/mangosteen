import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildSelfSpawnArgs, resolveReleaseTargetName } from "../../src/core/runtime_binary.ts";
import {
  buildServiceRestartSubArgs,
  buildUnmanagedRestartShellCommand,
  checkHubUpdate,
  compareSemver,
  getHubVersionInfo,
  performHubUpgrade,
  scheduleHubRestart,
  selectLatestHubRelease,
} from "../../src/hub/self_update.ts";
import { registerEmbeddedWebAssets } from "../../src/server/embedded_web_assets.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createWebAssets } from "../../src/server/web_assets.ts";

afterEach(() => {
  registerEmbeddedWebAssets(null as never);
});

describe("self_update & standalone binary runtime", () => {
  it("compares semantic versions accurately", () => {
    expect(compareSemver("7.1.0", "7.0.0")).toBe(1);
    expect(compareSemver("v7.0.0", "7.0.0")).toBe(0);
    expect(compareSemver("hub-v7.2.0", "7.0.0")).toBe(1);
    expect(compareSemver("6.9.9", "7.0.0")).toBe(-1);
    expect(compareSemver("7.0.1-beta.1", "7.0.0")).toBe(1);
  });

  it("builds spawn arguments cleanly for both source and binary modes", () => {
    const src = buildSelfSpawnArgs(["serve", "--hub"], {
      execPath: "/usr/bin/bun",
      cliPath: "/repo/src/cli/index.ts",
      binaryMode: false,
    });
    expect(src).toEqual({
      cmd: "/usr/bin/bun",
      args: ["run", "/repo/src/cli/index.ts", "serve", "--hub"],
    });

    const bin = buildSelfSpawnArgs(["serve", "--hub"], {
      execPath: "/home/user/.local/bin/mgs",
      binaryMode: true,
    });
    expect(bin).toEqual({
      cmd: "/home/user/.local/bin/mgs",
      args: ["serve", "--hub"],
    });
  });

  it("builds unmanaged restart handoff waiting for old PID and preserving host/port", () => {
    const cmd = buildUnmanagedRestartShellCommand({
      oldPid: 42424,
      cmd: "/home/user/.local/bin/mgs",
      args: ["serve", "--hub", "--host", "0.0.0.0", "--port", "4399"],
      logFile: "/home/user/.mangosteen-hub/daemon.log",
    });
    expect(cmd).toContain("kill -0 42424");
    expect(cmd).toContain("unset MANGOSTEEN_HUB_PID INVOCATION_ID XPC_SERVICE_NAME");
    expect(cmd).toContain("exec '/home/user/.local/bin/mgs' 'serve' '--hub' '--host' '0.0.0.0' '--port' '4399'");
    expect(cmd).toContain("'/home/user/.mangosteen-hub/daemon.log'");
  });

  it("selects latest published Hub release even when a desktop-v* release is newer", async () => {
    const picked = selectLatestHubRelease([
      {
        draft: false,
        tag_name: "desktop-v0.4.0",
        assets: [{ name: "Mangosteen.msi", browser_download_url: "https://example.com/desktop.msi" }],
      },
      {
        draft: true,
        tag_name: "hub-v7.5.0",
        assets: [{ name: "manifest.json", browser_download_url: "https://example.com/draft/manifest.json" }],
      },
      {
        draft: false,
        tag_name: "hub-v7.3.0",
        assets: [{ name: "manifest.json", browser_download_url: "https://example.com/hub-v7.3.0/manifest.json" }],
      },
    ]);
    expect(picked).toEqual({
      tagName: "hub-v7.3.0",
      manifestUrl: "https://example.com/hub-v7.3.0/manifest.json",
    });

    const targetName = resolveReleaseTargetName() ?? "mgs-linux-x64";
    const key = targetName.replace(/^mgs-/, "");
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/releases?per_page=")) {
        return new Response(
          JSON.stringify([
            {
              draft: false,
              tag_name: "desktop-v0.5.0",
              assets: [{ name: "Mangosteen.dmg", browser_download_url: "https://example.com/desktop.dmg" }],
            },
            {
              draft: false,
              tag_name: "hub-v99.0.0",
              assets: [{ name: "manifest.json", browser_download_url: "https://example.com/hub-v99/manifest.json" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          version: "99.0.0",
          commit: "deadbeef1234",
          protocolVersion: 1,
          binaries: {
            [key]: {
              file: targetName,
              sha256: "abc123",
              size: 1024,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await checkHubUpdate({ repo: "tsien-dev/mangosteen", fetchFn: mockFetch });
    expect(result.error).toBeUndefined();
    expect(result.updateAvailable).toBe(true);
    expect(result.latestVersion).toBe("99.0.0");
    expect(result.downloadUrl).toBe(`https://github.com/tsien-dev/mangosteen/releases/download/hub-v99.0.0/${targetName}`);
  });

  it("rejects downgrades and treats same-version binary upgrades as no-op without downloading", async () => {
    const targetName = resolveReleaseTargetName() ?? "mgs-linux-x64";
    const key = targetName.replace(/^mgs-/, "");
    registerEmbeddedWebAssets({
      version: "7.5.0",
      commit: "abcdef012345",
      buildTime: "2026-12-16T00:00:00Z",
      html: "<html></html>",
      css: "",
      js: "",
      chunks: {},
      brand: {},
    });

    let downloadCalls = 0;
    const makeManifestFetch = (version: string, commit: string) => async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version,
            commit,
            binaries: {
              [key]: { file: targetName, sha256: "deadbeef", size: 100, url: `https://example.com/${targetName}` },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      downloadCalls++;
      return new Response("binary-bytes", { status: 200 });
    };

    // Older release -> must reject downgrade with conflict error and zero download calls.
    await expect(
      performHubUpgrade({
        manifestUrl: "https://example.com/manifest.json",
        fetchFn: makeManifestFetch("7.4.0", "111111111111"),
        skipRestart: true,
      }),
    ).rejects.toThrow(/拒绝降级/);
    expect(downloadCalls).toBe(0);

    // Same version & commit -> no-op with restarting: false and zero download calls.
    const noop = await performHubUpgrade({
      manifestUrl: "https://example.com/manifest.json",
      fetchFn: makeManifestFetch("7.5.0", "abcdef012345"),
      skipRestart: true,
    });
    expect(noop.restarting).toBe(false);
    expect(downloadCalls).toBe(0);
  });

  it("handles unreachable manifest gracefully", async () => {
    const mockFetch = async () => new Response("Not Found", { status: 404 });
    const result = await checkHubUpdate({
      manifestUrl: "https://example.com/manifest.json",
      fetchFn: mockFetch,
    });
    expect(result.updateAvailable).toBe(false);
    expect(result.error).toContain("404");
  });

  it("serves embedded pre-built web assets without touching disk", async () => {
    registerEmbeddedWebAssets({
      version: "7.2.0",
      commit: "abcdef012345",
      buildTime: "2026-12-16T00:00:00Z",
      html: "<!doctype html><html><body>Embedded OK</body></html>",
      css: "body{color:purple;}",
      js: "console.log('embedded');",
      chunks: {
        "/chunks/test-123.js": Buffer.from("export const ok = 1;").toString("base64"),
      },
      brand: {
        "/favicon.svg": Buffer.from("<svg></svg>").toString("base64"),
      },
      xtermCss: ".xterm{}",
      mermaidJs: Buffer.from("window.mermaid={};").toString("base64"),
    });

    const info = getHubVersionInfo();
    expect(info.installMode).toBe("binary");
    expect(info.version).toBe("7.2.0");
    expect(info.commit).toBe("abcdef012345");

    const assets = await createWebAssets("/non-existent-web-dir", false, () => {});
    const htmlRes = await assets.fetch(new Request("http://127.0.0.1/"), new URL("http://127.0.0.1/"));
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("Embedded OK");

    const jsRes = await assets.fetch(new Request("http://127.0.0.1/app.js"), new URL("http://127.0.0.1/app.js"));
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain("embedded");

    const cssRes = await assets.fetch(new Request("http://127.0.0.1/styles.css"), new URL("http://127.0.0.1/styles.css"));
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toContain("purple");

    const chunkRes = await assets.fetch(
      new Request("http://127.0.0.1/chunks/test-123.js"),
      new URL("http://127.0.0.1/chunks/test-123.js"),
    );
    expect(chunkRes.status).toBe(200);
    expect(await chunkRes.text()).toContain("export const ok = 1;");

    const svgRes = await assets.fetch(new Request("http://127.0.0.1/favicon.svg"), new URL("http://127.0.0.1/favicon.svg"));
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("Content-Type")).toBe("image/svg+xml");
  });

  it("uses valid CLI restart sub-commands for hub and node service restarts", async () => {
    expect(buildServiceRestartSubArgs("hub")).toEqual(["service", "restart"]);
    expect(buildServiceRestartSubArgs("node")).toEqual(["node", "restart"]);

    const tmpHubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-node-svc-restart-"));
    try {
      fs.writeFileSync(
        path.join(tmpHubDir, "node_service.json"),
        JSON.stringify({
          schemaVersion: 1,
          manager: "systemd",
          id: "mangosteen-node.service",
          definitionPath: path.join(tmpHubDir, "mangosteen-node.service"),
          bunPath: "/usr/bin/bun",
          cliPath: "/repo/src/cli/index.ts",
          workingDirectory: tmpHubDir,
          hubDir: tmpHubDir,
          path: "/usr/bin",
        }),
      );

      expect(getHubVersionInfo(tmpHubDir, "node").serviceManaged).toBe(true);
      expect(getHubVersionInfo(tmpHubDir, "hub").serviceManaged).toBe(false);

      const calls: Array<{ cmd: string; args: string[]; hubDir?: string }> = [];
      const res = scheduleHubRestart({
        hubDir: tmpHubDir,
        role: "node",
        delayMs: 5,
        spawnFn: ((cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
          calls.push({ cmd, args: [...args], hubDir: opts?.env?.MANGOSTEEN_HUB_DIR });
          return { unref() {} } as never;
        }) as never,
      });

      expect(res.scheduled).toBe(true);
      expect(res.strategy).toBe("service");
      expect(res.previousPid).toBe(process.pid);

      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args.slice(-2)).toEqual(["node", "restart"]);
      expect(calls[0]!.args).not.toContain("service");
      expect(calls[0]!.hubDir).toBe(tmpHubDir);
    } finally {
      fs.rmSync(tmpHubDir, { recursive: true, force: true });
    }
  });

  it("rejects Hub lifecycle actions on project-only (non-Hub) servers", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-proj-only-"));
    const server = await startMangosteenServer({
      root: tmp,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
    });
    try {
      const healthRes = await fetch(`${server.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; hubMode: boolean; version: string };
      expect(health.ok).toBe(true);
      expect(health.hubMode).toBe(false);
      expect(typeof health.version).toBe("string");

      const restartRes = await fetch(`${server.url}/api/hub/restart`, { method: "POST" });
      expect(restartRes.status).toBe(501);
      const upgradeRes = await fetch(`${server.url}/api/hub/upgrade`, { method: "POST" });
      expect(upgradeRes.status).toBe(501);
      const checkRes = await fetch(`${server.url}/api/hub/update-check`);
      expect(checkRes.status).toBe(501);
    } finally {
      server.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
