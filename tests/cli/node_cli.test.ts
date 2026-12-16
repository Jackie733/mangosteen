import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseCliArgs } from "../../src/cli/args.ts";
import { createNodeServiceManager, renderNodeServiceDefinition } from "../../src/cli/node_service.ts";
import { runCli } from "../../src/cli/index.ts";
import { writeNodeClientConfig } from "../../src/hub/nodes/node_registry.ts";
import { writeDaemonInfo } from "../../src/hub/registry.ts";

const tempDirs: string[] = [];
let prevHubDir: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  prevHubDir = undefined;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Node CLI args, enrollment warnings, and node user-service lifecycle", () => {
  test("parses --hub as value-taking for mgs nodes while keeping it boolean for mgs serve", () => {
    const nodesParsed = parseCliArgs(["nodes", "add", "wsl", "--hub", "http://192.168.1.50:4318", "--name", "WSL"]);
    expect(nodesParsed.command).toBe("nodes");
    expect(nodesParsed.positionals).toEqual(["add", "wsl"]);
    expect(nodesParsed.flags.get("hub")).toBe("http://192.168.1.50:4318");
    expect(nodesParsed.flags.get("name")).toBe("WSL");

    const serveParsed = parseCliArgs(["serve", "--hub", "--port", "4318"]);
    expect(serveParsed.command).toBe("serve");
    expect(serveParsed.flags.get("hub")).toBe(true);
    expect(serveParsed.flags.get("port")).toBe("4318");
  });

  test("mgs nodes add avoids advertising a loopback address and emits guidance warning", async () => {
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = makeTempDir("mgs-cli-nodes-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    writeDaemonInfo({
      pid: process.pid,
      port: 4318,
      hostname: "127.0.0.1",
      url: "http://127.0.0.1:4318",
      startedAt: Date.now(),
      version: "7.0.0",
    });

    const out: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli(["nodes", "add", "wsl", "--json"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    const payload = JSON.parse(out.join("")) as { connectCommand: string; warning?: string };
    expect(payload.connectCommand).not.toContain("127.0.0.1");
    expect(payload.warning).toContain("回环地址");
  });

  test("systemd definition escapes literal % and $ safely", () => {
    const def = renderNodeServiceDefinition(
      {
        schemaVersion: 1,
        manager: "systemd",
        id: "mangosteen-node.service",
        definitionPath: "/tmp/mangosteen-node.service",
        bunPath: "/opt/100%bun/$HOME/bun",
        cliPath: "/srv/app%20/$USER/index.ts",
        workingDirectory: "/home/user%1",
        hubDir: "/home/user%1/.mangosteen-hub",
        path: "/usr/bin:/opt/100%bin",
      },
      "/home/user%1",
    );
    expect(def).toContain("WorkingDirectory=/home/user%%1");
    expect(def).toContain('Environment="HOME=/home/user%%1"');
    expect(def).toContain('Environment="PATH=/usr/bin:/opt/100%%bin"');
    expect(def).toContain('ExecStart="/opt/100%%bun/$$HOME/bun" "run" "/srv/app%%20/$$USER/index.ts" "node" "run"');
  });

  test("failed native node service install rolls back unit file and writes no false record", async () => {
    const home = makeTempDir("mgs-node-svc-home-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "wsl", token: "mgsn_test" }, hubDir);

    const mgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      runCommand: async (_cmd, args) => {
        if (args.includes("enable")) return { exitCode: 1, stdout: "", stderr: "systemd unavailable" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await expect(mgr.control("install")).rejects.toThrow("systemd unavailable");
    expect(mgr.readInstallation()).toBeNull();
    const unitFile = path.join(home, ".config", "systemd", "user", "mangosteen-node.service");
    expect(fs.existsSync(unitFile)).toBe(false);
  });

  test("macOS launchd node service bootstraps unloaded service on start after stop", async () => {
    const home = makeTempDir("mgs-node-svc-mac-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "mac", token: "mgsn_test" }, hubDir);

    let loaded = false;
    const calls: string[][] = [];
    const mgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "darwin",
      uid: 501,
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "print") {
          return loaded
            ? { exitCode: 0, stdout: "state = running\n", stderr: "" }
            : { exitCode: 113, stdout: "", stderr: "Could not find service" };
        }
        if (args[0] === "bootstrap") {
          loaded = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "bootout") {
          loaded = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const installed = await mgr.control("install");
    expect(installed.installed).toBe(true);
    expect(installed.active).toBe(true);

    const stopped = await mgr.control("stop");
    expect(stopped.active).toBe(false);
    expect(loaded).toBe(false);

    // Starting after bootout must call bootstrap rather than failing with kickstart.
    calls.length = 0;
    const restarted = await mgr.control("start");
    expect(restarted.active).toBe(true);
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(true);
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "kickstart")).toBe(false);
  });
});
