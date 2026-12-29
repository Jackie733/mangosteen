import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createRegisteredNode,
  listRegisteredNodes,
  nodeClientConfigPath,
  nodesRegistryPath,
  normalizeNodeId,
  readNodeClientConfig,
  removeRegisteredNode,
  rotateRegisteredNodeToken,
  updateRegisteredNodeCache,
  verifyRegisteredNodeToken,
  writeNodeClientConfig,
} from "../../src/hub/nodes/node_registry.ts";
import {
  formatScopedProjectId,
  LOCAL_NODE_ID,
  parseScopedProjectId,
} from "../../src/hub/nodes/types.ts";

const tempDirs: string[] = [];

function makeTempHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-node-reg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Node registry & scoped project IDs", () => {
  test("formats and parses local vs remote scoped project IDs without collisions", () => {
    expect(formatScopedProjectId(LOCAL_NODE_ID, "workbench-1234abcd")).toBe("workbench-1234abcd");
    expect(parseScopedProjectId("workbench-1234abcd")).toEqual({
      nodeId: LOCAL_NODE_ID,
      localProjectId: "workbench-1234abcd",
      isRemote: false,
    });
    expect(parseScopedProjectId("__general__")).toEqual({
      nodeId: LOCAL_NODE_ID,
      localProjectId: "__general__",
      isRemote: false,
    });

    const scoped = formatScopedProjectId("wsl", "demo-app-99aa11bb");
    expect(scoped).toBe("wsl::demo-app-99aa11bb");
    expect(parseScopedProjectId(scoped)).toEqual({
      nodeId: "wsl",
      localProjectId: "demo-app-99aa11bb",
      isRemote: true,
    });
  });

  test("rejects reserved or invalid node IDs", () => {
    expect(normalizeNodeId("WSL-Dev")).toBe("wsl-dev");
    expect(() => normalizeNodeId("local")).toThrow();
    expect(() => normalizeNodeId("!!!")).toThrow();
  });

  test("creates, verifies, caches, rotates, and removes remote nodes with 0600 permissions", () => {
    const hubDir = makeTempHubDir();
    const created = createRegisteredNode({ id: "wsl", name: "Windows WSL" }, hubDir);
    expect(created.node.id).toBe("wsl");
    expect(created.node.name).toBe("Windows WSL");
    expect(created.token.startsWith("mgsn_")).toBe(true);

    const fileStat = fs.statSync(nodesRegistryPath(hubDir));
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Plaintext token must never be persisted on disk.
    const rawDisk = fs.readFileSync(nodesRegistryPath(hubDir), "utf8");
    expect(rawDisk).not.toContain(created.token);

    expect(verifyRegisteredNodeToken("wsl", created.token, hubDir)?.id).toBe("wsl");
    expect(verifyRegisteredNodeToken("wsl", "wrong-token", hubDir)).toBeNull();
    expect(verifyRegisteredNodeToken("unknown", created.token, hubDir)).toBeNull();

    const metaWithRuntime = {
      platform: "linux",
      arch: "x64",
      hostname: "win-wsl",
      version: "7.0.0",
      runtimeId: "11111111-2222-4333-8444-555555555555",
      protocolVersion: 1,
      capabilities: ["runtime-id", "attached-runtime", "scope-local"],
    };
    updateRegisteredNodeCache(
      "wsl",
      {
        lastSeenAt: 1700000000000,
        meta: metaWithRuntime,
        projects: [
          {
            id: "demo-11223344",
            name: "demo",
            root: "/home/dev/demo",
            initialized: true,
            isGitRepo: true,
            openCount: 2,
            attentionCount: 1,
            runningCount: 0,
          },
        ],
      },
      hubDir,
    );

    const listed = listRegisteredNodes(hubDir);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.cachedProjects?.[0]?.id).toBe("demo-11223344");
    expect(listed[0]?.lastMeta?.hostname).toBe("win-wsl");
    expect(listed[0]?.lastMeta?.runtimeId).toBe("11111111-2222-4333-8444-555555555555");
    expect(listed[0]?.lastMeta?.protocolVersion).toBe(1);
    expect(listed[0]?.lastMeta?.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);

    const rotated = rotateRegisteredNodeToken("wsl", hubDir);
    expect(rotated.token).not.toBe(created.token);
    expect(verifyRegisteredNodeToken("wsl", created.token, hubDir)).toBeNull();
    expect(verifyRegisteredNodeToken("wsl", rotated.token, hubDir)?.id).toBe("wsl");

    removeRegisteredNode("wsl", hubDir);
    expect(listRegisteredNodes(hubDir)).toHaveLength(0);
  });

  test("persists and reloads node client configuration with 0600 permissions", () => {
    const hubDir = makeTempHubDir();
    const written = writeNodeClientConfig(
      { hubUrl: "http://192.168.1.10:4318/extra/path", nodeId: "WSL", token: "mgsn_secret123" },
      hubDir,
    );
    expect(written.hubUrl).toBe("http://192.168.1.10:4318");
    expect(written.nodeId).toBe("wsl");

    const stat = fs.statSync(nodeClientConfigPath(hubDir));
    expect(stat.mode & 0o777).toBe(0o600);

    const loaded = readNodeClientConfig(hubDir);
    expect(loaded?.hubUrl).toBe("http://192.168.1.10:4318");
    expect(loaded?.nodeId).toBe("wsl");
    expect(loaded?.token).toBe("mgsn_secret123");
  });
});
