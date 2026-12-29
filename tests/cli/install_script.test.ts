import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/install.sh");

interface FixtureServer {
  baseUrl: string;
  stop: () => void;
}

const cleanupDirs: string[] = [];
const cleanupServers: FixtureServer[] = [];

afterEach(() => {
  while (cleanupServers.length > 0) {
    cleanupServers.pop()?.stop();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function buildMockMgsBinary(): string {
  // Pure POSIX shell mock `mgs` binary driven by env vars and logging every invocation
  // to `$MOCK_MGS_LOG` (redacting `--token <val>` so assertions can inspect command order safely).
  return `#!/usr/bin/env sh
set -eu

LOG_FILE="\${MOCK_MGS_LOG:-}"
HUB_DIR="\${MANGOSTEEN_HUB_DIR:-\$HOME/.mangosteen-hub}"

log_call() {
  if [ -n "\$LOG_FILE" ]; then
    _out=""
    _mask_next=0
    for _arg in "\$@"; do
      if [ "\$_mask_next" -eq 1 ]; then
        _arg="<REDACTED>"
        _mask_next=0
      elif [ "\$_arg" = "--token" ]; then
        _mask_next=1
      fi
      if [ -z "\$_out" ]; then
        _out="\$_arg"
      else
        _out="\$_out \$_arg"
      fi
    done
    printf '%s\\n' "\$_out" >> "\$LOG_FILE"
  fi
}

log_call "\$@"

case "\${1:-}" in
  service)
    case "\${2:-}" in
      status)
        if [ "\${MOCK_HUB_INSTALLED:-0}" = "1" ]; then
          printf '{"installed":true,"active":true,"healthy":true,"url":"http://127.0.0.1:4318"}\\n'
        else
          printf '{"installed":false,"active":false,"healthy":false,"url":null}\\n'
        fi
        exit 0
        ;;
      install)
        if [ "\${MOCK_SERVICE_INSTALL_FAIL:-0}" = "1" ]; then
          echo "service manager unavailable" >&2
          exit 1
        fi
        mkdir -p "\$HUB_DIR"
        printf '{"schemaVersion":1,"id":"mangosteen-hub-mock.service"}\\n' > "\$HUB_DIR/service.json"
        exit 0
        ;;
    esac
    ;;
  start)
    exit 0
    ;;
  status)
    if [ "\${MOCK_ACTIVE_TASKS:-0}" = "1" ]; then
      printf '{"running":true,"activeTasks":1}\\n'
    elif [ "\${MOCK_HUB_INSTALLED:-0}" = "1" ]; then
      printf '{"running":true,"runtimeId":"11111111-1111-4111-8111-111111111111"}\\n'
    else
      printf '{"running":false,"runtimeId":null}\\n'
    fi
    exit 0
    ;;
  tasks)
    if [ "\${MOCK_ACTIVE_GENERAL_TASK:-0}" = "1" ]; then
      printf '{"items":[{"id":"task-1","isRunning":true,"derivedStatus":"running"}]}\\n'
    else
      printf '{"items":[]}\\n'
    fi
    exit 0
    ;;
  node)
    case "\${2:-}" in
      status)
        if [ "\${MOCK_NODE_ACTIVE_TASKS:-0}" = "1" ]; then
          printf '{"installed":true,"active":true,"activeTasks":2}\\n'
        elif [ "\${MOCK_LEGACY_NODE:-0}" = "1" ]; then
          printf '{"installed":true,"active":true,"id":"mangosteen-node.service","nodeId":"wsl","hubUrl":"http://127.0.0.1:14318"}\\n'
        else
          printf '{"installed":false,"active":false}\\n'
        fi
        exit 0
        ;;
      stop)
        exit 0
        ;;
      uninstall)
        rm -f "\$HUB_DIR/node_service.json"
        if [ "\${MOCK_UNINSTALL_DELETES_CLIENT:-0}" = "1" ]; then
          rm -f "\$HUB_DIR/node_client.json"
        fi
        exit 0
        ;;
      connect)
        shift 2
        _url="\$1"
        shift 1
        _id=""
        _tok=""
        while [ \$# -gt 0 ]; do
          case "\$1" in
            --id) _id="\$2"; shift 2 ;;
            --token) _tok="\$2"; shift 2 ;;
            --save-only) shift 1 ;;
            *) shift 1 ;;
          esac
        done
        mkdir -p "\$HUB_DIR"
        printf '{"schemaVersion":1,"hubUrl":"%s","nodeId":"%s","token":"%s"}\\n' "\$_url" "\$_id" "\$_tok" > "\$HUB_DIR/node_client.json"
        chmod 600 "\$HUB_DIR/node_client.json"
        exit 0
        ;;
      export)
        case "\${3:-}" in
          enable)
            if [ ! -f "\$HUB_DIR/node_client.json" ]; then
              echo "missing node_client.json" >&2
              exit 1
            fi
            _allow=0
            if [ "\${4:-}" = "--allow-insecure-lan" ]; then
              _allow=1
            fi
            printf '{"schemaVersion":1,"allowInsecureLan":%s}\\n' "\$_allow" > "\$HUB_DIR/node_export.json"
            chmod 600 "\$HUB_DIR/node_export.json"
            exit 0
            ;;
        esac
        ;;
      install)
        mkdir -p "\$HUB_DIR"
        printf '{"schemaVersion":1,"id":"mangosteen-node.service"}\\n' > "\$HUB_DIR/node_service.json"
        exit 0
        ;;
      run)
        exit 0
        ;;
    esac
    ;;
esac

echo "Unexpected mock mgs call: \$*" >&2
exit 1
`;
}

function startBinaryFixtureServer(binaryBody: string): FixtureServer {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/mgs-")) {
        return new Response(binaryBody, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const handle: FixtureServer = {
    baseUrl: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
  cleanupServers.push(handle);
  return handle;
}

async function runInstallScript(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    // Strip proxy vars so curl against 127.0.0.1 fixture server never traverses a host proxy.
    if (/^(http|https|all)_proxy$/i.test(k)) continue;
    cleanEnv[k] = v;
  }
  cleanEnv.NO_PROXY = "127.0.0.1,localhost";
  cleanEnv.no_proxy = "127.0.0.1,localhost";
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete cleanEnv[k];
    else cleanEnv[k] = v;
  }

  const proc = Bun.spawn(["sh", INSTALL_SCRIPT, ...args], {
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout, stderr };
}

function readCalls(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

describe("scripts/install.sh", () => {
  it("passes strict POSIX sh syntax check (sh -n)", () => {
    const res = spawnSync("sh", ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
  });

  it("installs a fresh --hub Runtime with isolated dirs and valid JSON output", async () => {
    const root = makeTempDir("mgs-install-fresh-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--hub", "--host", "127.0.0.1", "--port", "14318", "--json"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
      },
    );

    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("hub");
    expect(json.binary).toBe(path.join(installDir, "mgs"));
    expect(json.url).toBe("http://127.0.0.1:14318");
    expect(json.serviceMode).toBe("service");
    expect(json.migratedLegacyNode).toBe(false);
    expect(json.exportEnabled).toBe(false);
    expect(json.backupDir).toBeNull();

    const calls = readCalls(logFile);
    expect(calls).toEqual(["service install --host 127.0.0.1 --port 14318"]);
  });

  it("migrates legacy mgs node under --hub --migrate-node, backs up configs mode 0700 without leaking tokens, restores node_client.json, and enables export", async () => {
    const root = makeTempDir("mgs-install-migrate-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });

    const secretToken = "mgs_super_secret_token_do_not_log_987654";
    fs.writeFileSync(path.join(hubDir, "hub.json"), JSON.stringify({ schemaVersion: 1, projects: [] }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(hubDir, "node_client.json"),
      JSON.stringify({ schemaVersion: 1, hubUrl: "http://127.0.0.1:14318", nodeId: "wsl", token: secretToken }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(hubDir, "node_export.json"),
      JSON.stringify({ schemaVersion: 1, hubUrl: "http://127.0.0.1:14318", nodeId: "wsl" }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(hubDir, "node_service.json"),
      JSON.stringify({ schemaVersion: 1, id: "mangosteen-node.service" }),
      { mode: 0o600 },
    );

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--hub", "--migrate-node", "--host", "127.0.0.1", "--port", "4318", "--json"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_LEGACY_NODE: "1",
        MOCK_UNINSTALL_DELETES_CLIENT: "1",
      },
    );

    expect(res.status).toBe(0);
    // Token must never appear in stdout or stderr.
    expect(res.stdout).not.toContain(secretToken);
    expect(res.stderr).not.toContain(secretToken);

    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("hub");
    expect(json.migratedLegacyNode).toBe(true);
    expect(json.exportEnabled).toBe(true);
    expect(typeof json.backupDir).toBe("string");

    const backupDir = json.backupDir as string;
    expect(backupDir.startsWith(path.join(hubDir, "backups", "pre-runtime-migration-"))).toBe(true);
    expect(fs.statSync(backupDir).mode & 0o777).toBe(0o700);
    for (const file of ["hub.json", "node_client.json", "node_export.json"]) {
      const backedUp = path.join(backupDir, file);
      expect(fs.existsSync(backedUp)).toBe(true);
      expect(fs.statSync(backedUp).mode & 0o777).toBe(0o600);
    }

    // node_client.json must have been restored from backup after uninstall deleted it.
    const restoredClient = JSON.parse(fs.readFileSync(path.join(hubDir, "node_client.json"), "utf8")) as {
      token: string;
      nodeId: string;
    };
    expect(restoredClient.nodeId).toBe("wsl");
    expect(restoredClient.token).toBe(secretToken);
    expect(fs.statSync(path.join(hubDir, "node_client.json")).mode & 0o777).toBe(0o600);

    const calls = readCalls(logFile);
    const stopIdx = calls.indexOf("node stop");
    const uninstallIdx = calls.indexOf("node uninstall");
    const serviceInstallIdx = calls.indexOf("service install --host 127.0.0.1 --port 4318");
    const exportEnableIdx = calls.indexOf("node export enable");

    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(uninstallIdx).toBeGreaterThan(stopIdx);
    expect(serviceInstallIdx).toBeGreaterThan(uninstallIdx);
    expect(exportEnableIdx).toBeGreaterThan(serviceInstallIdx);
    // --allow-insecure-lan must NOT be passed unless explicitly requested.
    expect(calls).not.toContain("node export enable --allow-insecure-lan");
    expect(calls).not.toContain("node install");
  });

  it("forwards --allow-insecure-lan to mgs node export enable ONLY when explicitly passed", async () => {
    const root = makeTempDir("mgs-install-insecure-lan-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(hubDir, "node_client.json"),
      JSON.stringify({ schemaVersion: 1, hubUrl: "http://192.168.1.50:4318", nodeId: "wsl", token: "tok_lan_123" }),
      { mode: 0o600 },
    );

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--hub", "--migrate-node", "--allow-insecure-lan", "--json"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_LEGACY_NODE: "1",
      },
    );

    expect(res.status).toBe(0);
    const calls = readCalls(logFile);
    expect(calls).toContain("node export enable --allow-insecure-lan");
    expect(res.stdout).not.toContain("tok_lan_123");
    expect(res.stderr).not.toContain("tok_lan_123");
  });

  it("refuses --migrate-node when active tasks are running without stopping or reinstalling services", async () => {
    const root = makeTempDir("mgs-install-active-task-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(hubDir, "node_service.json"), JSON.stringify({ schemaVersion: 1 }));

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--hub", "--migrate-node"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_LEGACY_NODE: "1",
        MOCK_NODE_ACTIVE_TASKS: "1",
      },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Refusing migration");
    const calls = readCalls(logFile);
    expect(calls).not.toContain("node stop");
    expect(calls).not.toContain("node uninstall");
    expect(calls.some((c) => c.startsWith("service install"))).toBe(false);
    expect(fs.existsSync(path.join(hubDir, "backups"))).toBe(false);
  });

  it("detects live on-disk running task runs (alive hubPid) and refuses migration before touching files", async () => {
    const root = makeTempDir("mgs-install-live-run-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const projRoot = path.join(root, "project-alpha");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    const runsDir = path.join(projRoot, ".mangosteen", "tasks", "task-live1", "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, "hub.json"),
      JSON.stringify({ schemaVersion: 1, projects: [{ id: "alpha", root: projRoot }] }),
    );
    fs.writeFileSync(
      path.join(runsDir, "run-1.json"),
      JSON.stringify({ id: "run-1", status: "running", hubPid: process.pid }),
    );

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--hub", "--migrate-node"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_LEGACY_NODE: "1",
      },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Refusing migration");
    expect(fs.existsSync(path.join(installDir, "mgs"))).toBe(false);
    expect(readCalls(logFile)).toEqual([]);
  });

  it("switches --node-join to node connect --save-only + node export enable when a full Hub Runtime already exists (never calls node install)", async () => {
    const root = makeTempDir("mgs-install-node-join-existing-hub-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });

    const secretToken = "mgs_join_token_secret_456";
    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      [
        "--base-url",
        server.baseUrl,
        "--install-dir",
        installDir,
        "--node-join",
        "http://127.0.0.1:14318",
        "--node-id",
        "wsl-dev",
        "--node-token",
        secretToken,
        "--json",
      ],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_HUB_INSTALLED: "1",
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain(secretToken);
    expect(res.stderr).not.toContain(secretToken);

    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("node-export");
    expect(json.nodeId).toBe("wsl-dev");
    expect(json.serviceMode).toBe("export");
    expect(json.exportEnabled).toBe(true);

    const calls = readCalls(logFile);
    expect(calls).toContain("node connect http://127.0.0.1:14318 --id wsl-dev --token <REDACTED> --save-only");
    expect(calls).toContain("node export enable");
    expect(calls).not.toContain("node install");
    expect(calls).not.toContain("node run");
  });

  it("preserves legacy headless --node-join behavior when no full Hub Runtime exists", async () => {
    const root = makeTempDir("mgs-install-node-join-headless-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });

    const secretToken = "mgs_headless_token_789";
    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      [
        "--base-url",
        server.baseUrl,
        "--install-dir",
        installDir,
        "--node-join",
        "http://127.0.0.1:14318",
        "--node-id",
        "linux-box",
        "--node-token",
        secretToken,
        "--json",
      ],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
        MOCK_HUB_INSTALLED: "0",
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain(secretToken);
    expect(res.stderr).not.toContain(secretToken);

    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("node");
    expect(json.nodeId).toBe("linux-box");
    expect(json.serviceMode).toBe("service");

    const calls = readCalls(logFile);
    expect(calls).toContain("node connect http://127.0.0.1:14318 --id linux-box --token <REDACTED> --save-only");
    expect(calls).toContain("node install");
    expect(calls).not.toContain("node export enable");
  });

  it("configures outbound sharing via --node-export without installing mgs node run", async () => {
    const root = makeTempDir("mgs-install-node-export-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });

    const secretToken = "mgs_export_secret_321";
    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      [
        "--base-url",
        server.baseUrl,
        "--install-dir",
        installDir,
        "--node-export",
        "http://192.168.1.20:4318",
        "--node-id",
        "wsl-home",
        "--node-token",
        secretToken,
        "--allow-insecure-lan",
        "--json",
      ],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain(secretToken);
    expect(res.stderr).not.toContain(secretToken);

    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("node-export");
    expect(json.nodeId).toBe("wsl-home");
    expect(json.serviceMode).toBe("export");
    expect(json.exportEnabled).toBe(true);

    const calls = readCalls(logFile);
    expect(calls).toEqual([
      "node connect http://192.168.1.20:4318 --id wsl-home --token <REDACTED> --save-only",
      "node export enable --allow-insecure-lan",
    ]);
  });

  it("supports bare --node-export when node_client.json already exists", async () => {
    const root = makeTempDir("mgs-install-node-export-existing-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(hubDir, "node_client.json"),
      JSON.stringify({ schemaVersion: 1, hubUrl: "http://127.0.0.1:14318", nodeId: "wsl", token: "existing_tok" }),
      { mode: 0o600 },
    );

    const server = startBinaryFixtureServer(buildMockMgsBinary());
    const res = await runInstallScript(
      ["--base-url", server.baseUrl, "--install-dir", installDir, "--node-export", "--json"],
      {
        HOME: homeDir,
        MANGOSTEEN_HUB_DIR: hubDir,
        MOCK_MGS_LOG: logFile,
      },
    );

    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("node-export");
    expect(json.nodeId).toBeNull();
    expect(json.serviceMode).toBe("export");
    expect(readCalls(logFile)).toEqual(["node export enable"]);
  });

  it("protects source-repo symlink installs from being overwritten", async () => {
    const root = makeTempDir("mgs-install-source-protect-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const installDir = path.join(root, "bin");
    const sourceRepo = path.join(root, "repo", "src", "cli");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(sourceRepo, { recursive: true });

    const sourceEntry = path.join(sourceRepo, "index.ts");
    fs.writeFileSync(sourceEntry, buildMockMgsBinary(), { mode: 0o755 });
    const symlinkBin = path.join(installDir, "mgs");
    fs.symlinkSync(sourceEntry, symlinkBin);

    // No HTTP server passed — proves source-install protection doesn't download or overwrite the symlink.
    const res = await runInstallScript(["--install-dir", installDir, "--hub", "--json"], {
      HOME: homeDir,
      MANGOSTEEN_HUB_DIR: hubDir,
      MOCK_MGS_LOG: logFile,
    });

    expect(res.status).toBe(0);
    expect(fs.lstatSync(symlinkBin).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(symlinkBin)).toBe(sourceEntry);
    expect(res.stderr).toContain("source-repo install");
    expect(readCalls(logFile)).toEqual(["service install --host 127.0.0.1 --port 4318"]);
  });
});
