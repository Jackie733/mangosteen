import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseCliArgs } from "../../src/cli/args.ts";
import { createNodeServiceManager, nodeCommandTimeoutMs, renderNodeServiceDefinition } from "../../src/cli/node_service.ts";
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

    const noLingerBeforeSubcmd = parseCliArgs(["node", "--no-linger", "install"]);
    expect(noLingerBeforeSubcmd.command).toBe("node");
    expect(noLingerBeforeSubcmd.positionals).toEqual(["install"]);
    expect(noLingerBeforeSubcmd.flags.get("no-linger")).toBe(true);

    const serviceNoLinger = parseCliArgs(["service", "install", "--no-linger", "--port", "4318"]);
    expect(serviceNoLinger.command).toBe("service");
    expect(serviceNoLinger.positionals).toEqual(["install"]);
    expect(serviceNoLinger.flags.get("no-linger")).toBe(true);
    expect(serviceNoLinger.flags.get("port")).toBe("4318");

    const exportInsecure = parseCliArgs(["node", "export", "--allow-insecure-lan", "enable"]);
    expect(exportInsecure.command).toBe("node");
    expect(exportInsecure.positionals).toEqual(["export", "enable"]);
    expect(exportInsecure.flags.get("allow-insecure-lan")).toBe(true);

    const holdInterval = parseCliArgs(["service", "hold", "--interval", "250", "--json"]);
    expect(holdInterval.command).toBe("service");
    expect(holdInterval.positionals).toEqual(["hold"]);
    expect(holdInterval.flags.get("interval")).toBe("250");
    expect(holdInterval.flags.get("json")).toBe(true);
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
    expect(def).toContain("Restart=always\nRestartSec=2\nRestartPreventExitStatus=78\nKillMode=control-group");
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

  test("captures and renders proxyEnv on systemd and launchd with 0600 permissions, and restarts active systemd on reinstall", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const home = makeTempDir(`mgs-node-proxy-${platform}-`);
      const hubDir = path.join(home, ".mangosteen-hub");
      writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "wsl", token: "mgsn_test" }, hubDir);

      let active = false;
      const calls: string[][] = [];
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        PATH: "/usr/bin:/bin",
        http_proxy: "http://127.0.0.1:2334",
        HTTPS_PROXY: "http://user:pass@127.0.0.1:2334",
        all_proxy: "socks5h://127.0.0.1:2334",
        NO_PROXY: "localhost,127.0.0.1",
        UNRELATED_SECRET: "must-not-be-persisted",
      };

      const mgr = createNodeServiceManager({
        home,
        hubDir,
        platform,
        uid: 501,
        env,
        runCommand: async (cmd, args) => {
          calls.push([cmd, ...args]);
          if (platform === "linux") {
            if (args[1] === "is-active") {
              return active
                ? { exitCode: 0, stdout: "active\n", stderr: "" }
                : { exitCode: 3, stdout: "inactive\n", stderr: "" };
            }
            if (args[1] === "enable" || args[1] === "restart") active = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "print") {
            return active
              ? { exitCode: 0, stdout: "state = running\n", stderr: "" }
              : { exitCode: 113, stdout: "", stderr: "Could not find service" };
          }
          if (args[0] === "bootstrap") active = true;
          if (args[0] === "bootout") active = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      const first = await mgr.control("install");
      expect(first.installed).toBe(true);
      expect(first.active).toBe(true);

      const installed = mgr.readInstallation()!;
      expect(installed.proxyEnv).toEqual({
        HTTPS_PROXY: "http://user:pass@127.0.0.1:2334",
        NO_PROXY: "localhost,127.0.0.1",
        http_proxy: "http://127.0.0.1:2334",
        all_proxy: "socks5h://127.0.0.1:2334",
      });

      const text = fs.readFileSync(installed.definitionPath, "utf8");
      expect(text).not.toContain("UNRELATED_SECRET");
      expect(text).not.toContain("must-not-be-persisted");
      if (platform === "linux") {
        expect(text).toContain('Environment="http_proxy=http://127.0.0.1:2334"');
        expect(text).toContain('Environment="HTTPS_PROXY=http://user:pass@127.0.0.1:2334"');
        expect(text).toContain('Environment="all_proxy=socks5h://127.0.0.1:2334"');
        expect(text).toContain('Environment="NO_PROXY=localhost,127.0.0.1"');
      } else {
        expect(text).toContain("<key>http_proxy</key><string>http://127.0.0.1:2334</string>");
        expect(text).toContain("<key>HTTPS_PROXY</key><string>http://user:pass@127.0.0.1:2334</string>");
        expect(text).toContain("<key>all_proxy</key><string>socks5h://127.0.0.1:2334</string>");
        expect(text).toContain("<key>NO_PROXY</key><string>localhost,127.0.0.1</string>");
      }
      expect(fs.statSync(installed.definitionPath).mode & 0o777).toBe(0o600);

      if (platform === "linux") {
        // Reinstalling from a non-interactive shell without proxy env preserves existing proxyEnv.
        delete env.http_proxy;
        delete env.HTTPS_PROXY;
        delete env.all_proxy;
        delete env.NO_PROXY;
        await mgr.control("install");
        expect(mgr.readInstallation()!.proxyEnv).toEqual({
          HTTPS_PROXY: "http://user:pass@127.0.0.1:2334",
          NO_PROXY: "localhost,127.0.0.1",
          http_proxy: "http://127.0.0.1:2334",
          all_proxy: "socks5h://127.0.0.1:2334",
        });

        // Reinstalling while active must restart systemd so new Environment= lines take effect.
        calls.length = 0;
        env.http_proxy = "http://127.0.0.1:7890";
        await mgr.control("install");
        expect(calls.some((c) => c[0] === "systemctl" && c[2] === "restart")).toBe(true);
        expect(fs.readFileSync(installed.definitionPath, "utf8")).toContain('Environment="http_proxy=http://127.0.0.1:7890"');

        // Explicit clearProxy drops saved proxyEnv and restores 0644 permissions.
        await mgr.control("install", { clearProxy: true });
        expect(mgr.readInstallation()!.proxyEnv).toBeUndefined();
        expect(fs.statSync(installed.definitionPath).mode & 0o777).toBe(0o644);
      }
    }
  });

  test("rejects control characters in proxyEnv values and malformed persisted proxyEnv records", async () => {
    const home = makeTempDir("mgs-node-proxy-bad-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "wsl", token: "mgsn_test" }, hubDir);

    const badMgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      env: { HOME: home, PATH: "/usr/bin", http_proxy: "http://127.0.0.1:2334\nExecStart=/bin/evil" },
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    await expect(badMgr.control("install")).rejects.toThrow("控制字符或换行符");

    const goodMgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      env: { HOME: home, PATH: "/usr/bin" },
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    await goodMgr.control("install");
    const recordPath = path.join(hubDir, "node_service.json");
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(recordPath, JSON.stringify({ ...record, proxyEnv: { API_KEY: "secret" } }));
    expect(() => goodMgr.readInstallation()).toThrow("proxyEnv.API_KEY");
  });

  test("failed systemd reinstall restores previous unit, enabled state, and running service without disabling", async () => {
    const home = makeTempDir("mgs-node-rollback-systemd-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "wsl", token: "mgsn_test" }, hubDir);

    let active = false;
    let enabled = false;
    let failFirstRestart = false;
    const calls: string[][] = [];
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin", http_proxy: "http://127.0.0.1:2334" };

    const mgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      env,
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        const sub = args[1];
        if (sub === "is-active") {
          return active
            ? { exitCode: 0, stdout: "active\n", stderr: "" }
            : { exitCode: 3, stdout: "inactive\n", stderr: "" };
        }
        if (sub === "is-enabled") {
          return enabled
            ? { exitCode: 0, stdout: "enabled\n", stderr: "" }
            : { exitCode: 1, stdout: "disabled\n", stderr: "" };
        }
        if (sub === "enable") {
          enabled = true;
          if (args.includes("--now")) active = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (sub === "disable") {
          enabled = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (sub === "restart") {
          if (failFirstRestart) {
            failFirstRestart = false;
            active = false;
            return { exitCode: 1, stdout: "", stderr: "restart failed" };
          }
          active = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await mgr.control("install");
    const installed = mgr.readInstallation()!;
    const prevUnit = fs.readFileSync(installed.definitionPath, "utf8");
    expect(active).toBe(true);
    expect(enabled).toBe(true);

    // Simulate a failed reinstall after proxy change where restart stops the old process and fails.
    calls.length = 0;
    env.http_proxy = "http://127.0.0.1:9999";
    failFirstRestart = true;
    await expect(mgr.control("install")).rejects.toThrow("restart failed");

    // Previous unit file, enabled state, and running service must all be restored.
    expect(fs.readFileSync(installed.definitionPath, "utf8")).toBe(prevUnit);
    expect(fs.statSync(installed.definitionPath).mode & 0o777).toBe(0o600);
    expect(enabled).toBe(true);
    expect(active).toBe(true);
    expect(calls.some((c) => c[2] === "disable")).toBe(false);
    expect(mgr.readInstallation()!.proxyEnv).toEqual({ http_proxy: "http://127.0.0.1:2334" });
  });

  test("failed launchd reinstall restores previous plist and re-bootstraps running service", async () => {
    const home = makeTempDir("mgs-node-rollback-launchd-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "mac", token: "mgsn_test" }, hubDir);

    let loaded = false;
    let failNextBootstrap = false;
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin", http_proxy: "http://127.0.0.1:2334" };

    const mgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "darwin",
      uid: 501,
      env,
      runCommand: async (_cmd, args) => {
        if (args[0] === "print") {
          return loaded
            ? { exitCode: 0, stdout: "state = running\n", stderr: "" }
            : { exitCode: 113, stdout: "", stderr: "Could not find service" };
        }
        if (args[0] === "bootout") {
          loaded = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "bootstrap") {
          if (failNextBootstrap) {
            failNextBootstrap = false;
            return { exitCode: 5, stdout: "", stderr: "bootstrap failed" };
          }
          loaded = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await mgr.control("install");
    const installed = mgr.readInstallation()!;
    const prevPlist = fs.readFileSync(installed.definitionPath, "utf8");
    expect(loaded).toBe(true);

    env.http_proxy = "http://127.0.0.1:9999";
    failNextBootstrap = true;
    await expect(mgr.control("install")).rejects.toThrow("bootstrap failed");

    expect(fs.readFileSync(installed.definitionPath, "utf8")).toBe(prevPlist);
    expect(loaded).toBe(true);
  });

  test("Linux node service auto-enables linger, honors --no-linger, degrades without rollback, and keeps macOS untouched", async () => {
    const home = makeTempDir("mgs-node-linger-linux-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "linux-box", token: "mgsn_test" }, hubDir);

    let active = false;
    let linger = false;
    let denyLinger = false;
    let unavailableLinger = false;
    const calls: string[][] = [];

    const mgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      username: "bob",
      env: { HOME: home, USER: "bob", PATH: "/usr/bin:/bin" },
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === "loginctl") {
          if (unavailableLinger) return { exitCode: 127, stdout: "", stderr: "loginctl: command not found" };
          if (args.includes("show-user")) {
            return { exitCode: 0, stdout: `Linger=${linger ? "yes" : "no"}\n`, stderr: "" };
          }
          if (args.includes("enable-linger")) {
            if (denyLinger) {
              return { exitCode: 1, stdout: "", stderr: "Access denied" };
            }
            linger = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[1] === "is-active") {
          return active
            ? { exitCode: 0, stdout: "active\n", stderr: "" }
            : { exitCode: 3, stdout: "inactive\n", stderr: "" };
        }
        if (args[1] === "enable" || args[1] === "restart") active = true;
        if (args[1] === "disable" || args[1] === "stop") active = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    // 1. --no-linger skips enable-linger and surfaces honest disabled status + warning.
    const skipped = await mgr.control("install", { noLinger: true });
    expect(skipped.installed).toBe(true);
    expect(skipped.active).toBe(true);
    expect(skipped.linger).toBe("disabled");
    expect(skipped.lingerWarning).toContain("--no-linger");
    expect(skipped.lingerWarning).toContain("断开会话或注销后不保活");
    expect(skipped.lingerWarning).toContain("sudo loginctl enable-linger bob");
    expect(calls.some((c) => c[0] === "loginctl" && c.includes("enable-linger"))).toBe(false);

    // 2. Polkit denial degrades without rolling back the installed unit or calling sudo.
    calls.length = 0;
    denyLinger = true;
    const denied = await mgr.control("install");
    expect(denied.installed).toBe(true);
    expect(denied.active).toBe(true);
    expect(denied.linger).toBe("disabled");
    expect(denied.lingerWarning).toContain("Access denied");
    expect(denied.lingerWarning).toContain("sudo loginctl enable-linger bob");
    expect(calls.some((c) => c[0] === "sudo")).toBe(false);
    expect(mgr.readInstallation()).not.toBeNull();

    // 3. Default install succeeds when allowed, and repeat install is idempotent.
    calls.length = 0;
    denyLinger = false;
    const enabled = await mgr.control("install");
    expect(enabled.linger).toBe("enabled");
    expect(enabled.lingerWarning).toBeUndefined();
    expect(calls.some((c) => c[0] === "loginctl" && c.includes("--no-ask-password") && c.includes("enable-linger"))).toBe(true);

    calls.length = 0;
    const repeat = await mgr.control("install");
    expect(repeat.linger).toBe("enabled");
    expect(calls.some((c) => c[0] === "loginctl" && c.includes("enable-linger"))).toBe(false);

    // 4. --no-linger never disables already-enabled linger.
    calls.length = 0;
    const keepEnabled = await mgr.control("install", { noLinger: true });
    expect(keepEnabled.linger).toBe("enabled");
    expect(calls.some((c) => c[0] === "loginctl" && c.includes("disable-linger"))).toBe(false);

    // 5. Missing loginctl reports unavailable in status.
    unavailableLinger = true;
    const unavailableStatus = await mgr.control("status");
    expect(unavailableStatus.linger).toBe("unavailable");
    expect(unavailableStatus.lingerWarning).toContain("未找到 loginctl");
    expect(unavailableStatus.lingerWarning).toContain("断开会话或注销后不保活");

    // 6. uninstall never invokes disable-linger and omits linger field when uninstalled.
    calls.length = 0;
    unavailableLinger = false;
    const removed = await mgr.control("uninstall");
    expect(removed.installed).toBe(false);
    expect("linger" in removed).toBe(false);
    expect(calls.some((c) => c[0] === "loginctl" && c.includes("disable-linger"))).toBe(false);

    // 7. macOS launchd branch never calls loginctl and omits linger fields.
    const macHome = makeTempDir("mgs-node-linger-mac-");
    const macHub = path.join(macHome, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "mac-box", token: "mgsn_test" }, macHub);
    const macCalls: string[][] = [];
    const macMgr = createNodeServiceManager({
      home: macHome,
      hubDir: macHub,
      platform: "darwin",
      uid: 501,
      runCommand: async (cmd, args) => {
        macCalls.push([cmd, ...args]);
        if (args[0] === "print") return { exitCode: 0, stdout: "state = running\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const macInstalled = await macMgr.control("install", { noLinger: true });
    expect(macInstalled.installed).toBe(true);
    expect("linger" in macInstalled).toBe(false);
    expect("lingerWarning" in macInstalled).toBe(false);
    expect(macCalls.some((c) => c[0] === "loginctl")).toBe(false);

    // 8. F-2 regression: short timeout applies only to loginctl, never truncating systemd/launchd lifecycle jobs.
    expect(nodeCommandTimeoutMs("loginctl")).toBe(5_000);
    expect(nodeCommandTimeoutMs("systemctl")).toBeUndefined();
    expect(nodeCommandTimeoutMs("launchctl")).toBeUndefined();

    // 9. F-1 regression: mismatched USER/LOGNAME env still targets the actual process UID's account.
    const mismatchHome = makeTempDir("mgs-node-linger-uid-");
    const mismatchHub = path.join(mismatchHome, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "uid-check", token: "mgsn_test" }, mismatchHub);
    const mismatchCalls: string[][] = [];
    const expectedProcessUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return typeof process.getuid === "function" ? String(process.getuid()) : "nobody";
      }
    })();
    const mismatchMgr = createNodeServiceManager({
      home: mismatchHome,
      hubDir: mismatchHub,
      platform: "linux",
      env: { HOME: mismatchHome, USER: "nobody", LOGNAME: "nobody", PATH: "/usr/bin:/bin" },
      runCommand: async (cmd, args) => {
        mismatchCalls.push([cmd, ...args]);
        if (cmd === "loginctl" && args.includes("show-user")) {
          return { exitCode: 0, stdout: "Linger=yes\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await mismatchMgr.control("install");
    const mismatchLoginctl = mismatchCalls.filter((c) => c[0] === "loginctl");
    expect(mismatchLoginctl.length).toBeGreaterThan(0);
    expect(mismatchLoginctl.every((c) => c[c.length - 1] === expectedProcessUser)).toBe(true);
    expect(mismatchLoginctl.some((c) => c.includes("nobody"))).toBe(false);
  });

  test("CLI mgs node commands wire --no-linger validation and linger output (JSON and human)", async () => {
    const home = makeTempDir("mgs-node-cli-linger-");
    const hubDir = path.join(home, ".mangosteen-hub");
    writeNodeClientConfig({ hubUrl: "http://192.168.1.10:4318", nodeId: "linux-node", token: "mgsn_test" }, hubDir);

    let active = false;
    let linger = false;
    const nodeMgr = createNodeServiceManager({
      home,
      hubDir,
      platform: "linux",
      username: "bob",
      env: { HOME: home, USER: "bob", PATH: "/usr/bin:/bin" },
      runCommand: async (cmd, args) => {
        if (cmd === "loginctl") {
          if (args.includes("show-user")) return { exitCode: 0, stdout: `Linger=${linger ? "yes" : "no"}\n`, stderr: "" };
          if (args.includes("enable-linger")) {
            linger = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
        }
        if (args[1] === "is-active") {
          return active
            ? { exitCode: 0, stdout: "active\n", stderr: "" }
            : { exitCode: 3, stdout: "inactive\n", stderr: "" };
        }
        if (args[1] === "enable" || args[1] === "restart") active = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const stubServices = {
      readServiceInstallation: () => null,
      installUserService: async () => {
        throw new Error("unused");
      },
      controlUserService: async () => {
        throw new Error("unused");
      },
      nodeService: nodeMgr,
    };

    const runCapture = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stderr.write;
      try {
        const code = await runCli(argv, stubServices);
        return { code, stdout: out.join(""), stderr: err.join("") };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    const installSkipped = await runCapture(["node", "install", "--no-linger"]);
    expect(installSkipped.code).toBe(0);
    expect(installSkipped.stdout).toContain("断开会话或注销后不保活");
    expect(installSkipped.stdout).toContain("sudo loginctl enable-linger bob");

    const statusJson = await runCapture(["node", "status", "--json"]);
    expect(statusJson.code).toBe(0);
    const statusPayload = JSON.parse(statusJson.stdout) as { linger?: string; lingerWarning?: string };
    expect(statusPayload.linger).toBe("disabled");
    expect(statusPayload.lingerWarning).toContain("sudo loginctl enable-linger bob");

    const badStatusFlag = await runCapture(["node", "status", "--no-linger"]);
    expect(badStatusFlag.code).toBe(1);
    expect(badStatusFlag.stderr).toContain("未知节点服务参数: --no-linger");

    const badValFlag = await runCapture(["node", "install", "--no-linger=1"]);
    expect(badValFlag.code).toBe(1);
    expect(badValFlag.stderr).toContain("--no-linger 不接受参数值");

    const installEnabled = await runCapture(["node", "install", "--json"]);
    expect(installEnabled.code).toBe(0);
    const enabledPayload = JSON.parse(installEnabled.stdout) as { linger?: string; lingerWarning?: string };
    expect(enabledPayload.linger).toBe("enabled");
    expect(enabledPayload.lingerWarning).toBeUndefined();
  });
});
