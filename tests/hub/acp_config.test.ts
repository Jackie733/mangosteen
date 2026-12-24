import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import {
  acpConfigPath,
  deleteCustomAcpAgent,
  formatCustomAcpModelId,
  parseCustomAcpModelId,
  readAcpConfigFile,
  sanitizeCustomAcpAgent,
  testCustomAcpAgent,
  tryReadAcpConfigStatus,
  upsertCustomAcpAgent,
  writeAcpConfigFile,
} from "../../src/hub/acp_config.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-acp-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M6 Custom ACP Config (acp.json)", () => {
  test("writes atomically with 0o600 permissions, supports upsert/delete, and sanitizes env values", () => {
    const hubDir = makeTempDir();
    expect(readAcpConfigFile(hubDir)).toEqual({ schemaVersion: 1, agents: [] });

    const saved = upsertCustomAcpAgent(
      {
        id: "my-agent",
        name: "My ACP Agent",
        command: "bun",
        args: ["run", "agent.ts"],
        env: { SECRET_API_KEY: "sk-never-expose-123" },
        models: ["claude-4", "gpt-5"],
        defaultModel: "claude-4",
      },
      hubDir,
    );
    expect(saved.agents).toHaveLength(1);
    const mode = fs.statSync(acpConfigPath(hubDir)).mode & 0o777;
    expect(mode).toBe(0o600);

    const sanitized = sanitizeCustomAcpAgent(saved.agents[0]!);
    expect(sanitized.envKeys).toEqual(["SECRET_API_KEY"]);
    expect(JSON.stringify(sanitized)).not.toContain("sk-never-expose-123");

    const del = deleteCustomAcpAgent("my-agent", hubDir);
    expect(del.removed).toBe(true);
    expect(readAcpConfigFile(hubDir).agents).toHaveLength(0);
  });

  test("enforces fail-closed validation on corrupt entries, invalid IDs, and duplicate IDs", () => {
    const hubDir = makeTempDir();

    // Corrupt JSON
    fs.writeFileSync(acpConfigPath(hubDir), "{not json", "utf8");
    expect(() => readAcpConfigFile(hubDir)).toThrow(MangosteenError);
    const corruptStatus = tryReadAcpConfigStatus(hubDir);
    expect(corruptStatus.ok).toBe(false);
    if (!corruptStatus.ok) {
      expect(corruptStatus.messageKey).toBe("acp.errConfigCorrupt");
    }

    // One valid entry + one invalid ID entry -> whole file fails closed
    fs.writeFileSync(
      acpConfigPath(hubDir),
      JSON.stringify({
        schemaVersion: 1,
        agents: [
          { id: "good-agent", name: "Good", command: "/bin/echo" },
          { id: "BAD_ID!", name: "Bad", command: "/bin/echo" },
        ],
      }),
      "utf8",
    );
    expect(() => readAcpConfigFile(hubDir)).toThrow(MangosteenError);

    // Duplicate ID -> fails closed
    expect(() =>
      writeAcpConfigFile(
        {
          schemaVersion: 1,
          agents: [
            { id: "dup", name: "A", command: "/bin/echo" },
            { id: "dup", name: "B", command: "/bin/echo" },
          ],
        },
        hubDir,
      ),
    ).toThrow(MangosteenError);
  });

  test("formats and parses <agentId>/<model> identifiers", () => {
    expect(formatCustomAcpModelId("claude-code", "sonnet")).toBe("claude-code/sonnet");
    expect(formatCustomAcpModelId("claude-code")).toBe("claude-code/default");
    expect(parseCustomAcpModelId("claude-code/sonnet")).toEqual({
      agentId: "claude-code",
      model: "sonnet",
    });
    expect(parseCustomAcpModelId("claude-code/default")).toEqual({
      agentId: "claude-code",
    });
    expect(parseCustomAcpModelId("INVALID/model")).toBeNull();
  });

  test("testCustomAcpAgent verifies live stdio initialize handshake", async () => {
    const dir = makeTempDir();
    const script = path.join(dir, "mock-acp.ts");
    fs.writeFileSync(
      script,
      `
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of Bun.stdin.stream()) {
        buf += decoder.decode(chunk, { stream: true });
        for (const line of buf.split("\\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            console.log(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0" } }
            }));
            process.exit(0);
          }
        }
      }
      `,
      "utf8",
    );

    const res = await testCustomAcpAgent({
      id: "mock",
      name: "Mock ACP",
      command: process.execPath,
      args: [script],
    });
    expect(res.ok).toBe(true);
    expect(res.serverInfo).toEqual({ name: "mock-acp", version: "1.0" });
  });

  test("validates optional supportedEfforts, defaultEffort, and modelEfforts fail-closed", () => {
    const hubDir = makeTempDir();
    const saved = upsertCustomAcpAgent(
      {
        id: "claude-acp",
        name: "Claude ACP",
        command: "/bin/echo",
        models: ["claude-opus-4-6", "claude-3-5-sonnet", "fixed-variant"],
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        modelEfforts: {
          "claude-opus-4-6": { supportedEfforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
          "claude-3-5-sonnet": { supportedEfforts: [] },
          "fixed-variant": { defaultEffort: "high", effortLocked: true },
        },
      },
      hubDir,
    );
    const agent = saved.agents[0]!;
    expect(agent.supportedEfforts).toEqual(["low", "medium", "high"]);
    expect(agent.modelEfforts?.["claude-opus-4-6"]?.supportedEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(agent.modelEfforts?.["claude-3-5-sonnet"]?.supportedEfforts).toEqual([]);
    expect(sanitizeCustomAcpAgent(agent).modelEfforts?.["fixed-variant"]).toEqual({
      defaultEffort: "high",
      effortLocked: true,
    });

    // Invalid effort values fail closed
    expect(() =>
      upsertCustomAcpAgent(
        {
          id: "bad-effort",
          name: "Bad",
          command: "/bin/echo",
          supportedEfforts: ["insane" as never],
        },
        hubDir,
      ),
    ).toThrow(MangosteenError);

    expect(() =>
      upsertCustomAcpAgent(
        {
          id: "bad-model-effort",
          name: "Bad Model Effort",
          command: "/bin/echo",
          modelEfforts: { "claude-opus-4-6": { defaultEffort: "bogus" as never } },
        },
        hubDir,
      ),
    ).toThrow(MangosteenError);
  });
});
