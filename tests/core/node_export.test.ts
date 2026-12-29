import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import {
  isInsecureNonLoopbackUrl,
  nodeExportConfigPath,
  readNodeExportConfig,
  removeNodeExportConfig,
  validateNodeExportAgainstClient,
  writeNodeExportConfig,
  type NodeClientConfigLike,
} from "../../src/core/node_export.ts";

const tempDirs: string[] = [];

function makeTempHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-node-export-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("node_export", () => {
  test("writes 0600 node_export.json without copying tokens, reads it back, and removes idempotently", async () => {
    const hubDir = makeTempHubDir();
    expect(readNodeExportConfig(hubDir)).toBeNull();

    // Removing when absent is idempotent and does not error.
    expect(await removeNodeExportConfig(hubDir)).toEqual({ removed: false });
    expect(await removeNodeExportConfig(path.join(hubDir, "nonexistent-sub"))).toEqual({ removed: false });

    // Pass an object carrying a token property (like NodeClientConfig) to prove token is NEVER persisted.
    const clientLike: NodeClientConfigLike = {
      hubUrl: "http://127.0.0.1:14318/extra/path",
      nodeId: "WSL-Dev",
      token: "mgsn_super_secret_token",
    };
    const written = await writeNodeExportConfig(clientLike, hubDir);
    expect(written).toEqual({
      schemaVersion: 1,
      hubUrl: "http://127.0.0.1:14318",
      nodeId: "wsl-dev",
    });

    const file = nodeExportConfigPath(hubDir);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const rawDisk = fs.readFileSync(file, "utf8");
    expect(rawDisk).not.toContain("token");
    expect(rawDisk).not.toContain("mgsn_super_secret_token");

    expect(readNodeExportConfig(hubDir)).toEqual(written);

    // First disable removes file; second disable is idempotent.
    expect(await removeNodeExportConfig(hubDir)).toEqual({ removed: true });
    expect(readNodeExportConfig(hubDir)).toBeNull();
    expect(await removeNodeExportConfig(hubDir)).toEqual({ removed: false });
  });

  test("rejects invalid inputs and throws corrupt_record on malformed node_export.json", async () => {
    const hubDir = makeTempHubDir();
    await expect(writeNodeExportConfig({ hubUrl: "ftp://127.0.0.1:4318", nodeId: "wsl" }, hubDir)).rejects.toThrow(
      MangosteenError,
    );
    await expect(writeNodeExportConfig({ hubUrl: "http://127.0.0.1:4318", nodeId: "local" }, hubDir)).rejects.toThrow(
      MangosteenError,
    );

    fs.writeFileSync(nodeExportConfigPath(hubDir), "{not json", "utf8");
    try {
      readNodeExportConfig(hubDir);
      expect.unreachable("expected corrupt_record");
    } catch (err) {
      expect(err).toBeInstanceOf(MangosteenError);
      expect((err as MangosteenError).code).toBe("corrupt_record");
    }

    fs.writeFileSync(
      nodeExportConfigPath(hubDir),
      JSON.stringify({ schemaVersion: 2, hubUrl: "http://127.0.0.1:4318", nodeId: "wsl" }),
      "utf8",
    );
    try {
      readNodeExportConfig(hubDir);
      expect.unreachable("expected corrupt_record");
    } catch (err) {
      expect(err).toBeInstanceOf(MangosteenError);
      expect((err as MangosteenError).code).toBe("corrupt_record");
    }
  });

  test("detects insecure cleartext http:// and ws:// URLs targeting non-loopback hosts", () => {
    // Insecure LAN / remote cleartext -> true
    expect(isInsecureNonLoopbackUrl("http://192.168.1.10:4318")).toBe(true);
    expect(isInsecureNonLoopbackUrl("ws://192.168.1.10:4318/ws/node")).toBe(true);
    expect(isInsecureNonLoopbackUrl("HTTP://10.0.0.5:4318")).toBe(true);
    expect(isInsecureNonLoopbackUrl("WS://ubuntu.internal:4318/ws/node")).toBe(true);
    expect(isInsecureNonLoopbackUrl("http://0.0.0.0:4318")).toBe(true);
    expect(isInsecureNonLoopbackUrl("http://127.evil.com:4318")).toBe(true);
    expect(isInsecureNonLoopbackUrl("http://[fe80::1]:4318")).toBe(true);
    expect(isInsecureNonLoopbackUrl("http://[::ffff:192.168.1.10]:4318")).toBe(true);

    // Safe loopback cleartext (e.g. ssh -L forward) -> false
    expect(isInsecureNonLoopbackUrl("http://127.0.0.1:14318")).toBe(false);
    expect(isInsecureNonLoopbackUrl("ws://127.0.0.1:14318/ws/node")).toBe(false);
    expect(isInsecureNonLoopbackUrl("http://127.0.0.2:4318")).toBe(false);
    expect(isInsecureNonLoopbackUrl("http://localhost:14318")).toBe(false);
    expect(isInsecureNonLoopbackUrl("ws://localhost:14318/ws/node")).toBe(false);
    expect(isInsecureNonLoopbackUrl("http://[::1]:14318")).toBe(false);
    expect(isInsecureNonLoopbackUrl("ws://[::1]:14318/ws/node")).toBe(false);
    expect(isInsecureNonLoopbackUrl("http://[::ffff:127.0.0.1]:14318")).toBe(false);

    // Safe encrypted non-loopback -> false
    expect(isInsecureNonLoopbackUrl("https://192.168.1.10:4318")).toBe(false);
    expect(isInsecureNonLoopbackUrl("wss://ubuntu.example.com/ws/node")).toBe(false);
    expect(isInsecureNonLoopbackUrl("https://hub.example.com")).toBe(false);
  });

  test("validates node_export authorization against node_client across token rotation and target changes", () => {
    const exportCfg = {
      schemaVersion: 1 as const,
      hubUrl: "http://127.0.0.1:14318",
      nodeId: "wsl",
    };

    // Missing client config
    expect(validateNodeExportAgainstClient(exportCfg, null)).toMatchObject({
      ok: false,
      reason: "client_missing",
    });

    // Matching target + token succeeds; rotating token for same target still succeeds.
    expect(
      validateNodeExportAgainstClient(exportCfg, {
        hubUrl: "http://127.0.0.1:14318/",
        nodeId: "wsl",
        token: "mgsn_token_v1",
      }),
    ).toEqual({
      ok: true,
      hubUrl: "http://127.0.0.1:14318",
      nodeId: "wsl",
    });
    expect(
      validateNodeExportAgainstClient(exportCfg, {
        hubUrl: "http://127.0.0.1:14318",
        nodeId: "wsl",
        token: "mgsn_token_v2_rotated",
      }),
    ).toEqual({
      ok: true,
      hubUrl: "http://127.0.0.1:14318",
      nodeId: "wsl",
    });

    // Missing/blank token fails
    expect(
      validateNodeExportAgainstClient(exportCfg, {
        hubUrl: "http://127.0.0.1:14318",
        nodeId: "wsl",
        token: "   ",
      }),
    ).toMatchObject({
      ok: false,
      reason: "token_missing",
    });

    // Changed hubUrl requires re-authorization
    expect(
      validateNodeExportAgainstClient(exportCfg, {
        hubUrl: "http://127.0.0.1:24318",
        nodeId: "wsl",
        token: "mgsn_token_v1",
      }),
    ).toMatchObject({
      ok: false,
      reason: "hub_url_mismatch",
    });

    // Changed nodeId requires re-authorization
    expect(
      validateNodeExportAgainstClient(exportCfg, {
        hubUrl: "http://127.0.0.1:14318",
        nodeId: "wsl-other",
        token: "mgsn_token_v1",
      }),
    ).toMatchObject({
      ok: false,
      reason: "node_id_mismatch",
    });
  });
});
