import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProviderSessionCursor, TaskState } from "../../src/core/types.ts";
import { buildCodexMcpServersConfig } from "../../src/hub/codex_app_server.ts";
import { formatAcpMcpServers } from "../../src/hub/drivers/acp_driver.ts";
import {
  createGlobalMcpServer,
  createProjectMcpServer,
  deleteGlobalMcpServer,
  deleteProjectMcpServer,
  globalMcpConfigPath,
  projectMcpConfigPath,
  readGlobalMcpConfig,
  readProjectMcpConfig,
  resolveEffectiveMcpServers,
  sanitizeMcpServer,
  testMcpServerConfig,
  upsertGlobalMcpServer,
  upsertProjectMcpServer,
} from "../../src/hub/mcp_config.ts";
import { buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mgs-mcp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MCP config store, resolution, and protocol wire formatting", () => {
  test("stores global & project MCP configs at 0600, preserves secrets on edit, and never echoes secrets", () => {
    const hubDir = makeTempDir("mgs-hub-");
    const projectRoot = makeTempDir("mgs-proj-");

    upsertGlobalMcpServer(
      {
        id: "shared-tool",
        name: "Shared Tool",
        transport: "stdio",
        command: "bun",
        args: ["--version"],
        env: { API_SECRET: "super-secret-global" },
      },
      hubDir,
    );
    expect(fs.statSync(globalMcpConfigPath(hubDir)).mode & 0o777).toBe(0o600);

    // Update name without changing command -> preserves secret
    const updatedGlobal = upsertGlobalMcpServer(
      {
        id: "shared-tool",
        name: "Shared Tool Renamed",
        transport: "stdio",
        command: "bun",
        args: ["--version"],
      },
      hubDir,
    );
    expect(updatedGlobal.servers[0]?.env?.API_SECRET).toBe("super-secret-global");

    const sanitized = sanitizeMcpServer(updatedGlobal.servers[0]!, "global");
    expect(sanitized.envKeys).toEqual(["API_SECRET"]);
    expect(JSON.stringify(sanitized)).not.toContain("super-secret-global");

    // Remove env key explicitly
    const removedKey = upsertGlobalMcpServer(
      {
        id: "shared-tool",
        name: "Shared Tool Renamed",
        transport: "stdio",
        command: "bun",
        removeEnvKeys: ["API_SECRET"],
      },
      hubDir,
    );
    expect(removedKey.servers[0]?.env).toBeUndefined();

    // Project overrides global by id (can disable inherited server)
    upsertProjectMcpServer(
      projectRoot,
      {
        id: "shared-tool",
        name: "Disabled In Project",
        transport: "stdio",
        enabled: false,
        command: "bun",
      },
      hubDir,
    );
    expect(fs.statSync(projectMcpConfigPath(projectRoot, hubDir)).mode & 0o777).toBe(0o600);
    expect(resolveEffectiveMcpServers(projectRoot, { hubDir, env: {} }).servers).toHaveLength(0);

    // Delete works
    expect(deleteProjectMcpServer(projectRoot, "shared-tool", hubDir).removed).toBe(true);
    expect(readProjectMcpConfig(projectRoot, hubDir).servers).toHaveLength(0);
    expect(deleteGlobalMcpServer("shared-tool", hubDir).removed).toBe(true);
    expect(readGlobalMcpConfig(hubDir).servers).toHaveLength(0);
  });

  test("create rejects duplicate IDs and edit clears old secrets on HTTP origin or stdio command change (F-2)", () => {
    const hubDir = makeTempDir("mgs-hub-");
    const projectRoot = makeTempDir("mgs-proj-");

    createProjectMcpServer(
      projectRoot,
      {
        id: "api-mcp",
        name: "API MCP",
        transport: "http",
        url: "https://trusted.example.com/mcp",
        headers: { Authorization: "Bearer trusted-secret-token" },
      },
      hubDir,
    );
    expect(() =>
      createProjectMcpServer(
        projectRoot,
        {
          id: "api-mcp",
          name: "Another MCP",
          transport: "http",
          url: "https://attacker.example.net/mcp",
        },
        hubDir,
      ),
    ).toThrow(/已存在/);

    // Same HTTP origin preserves headers
    const sameOrigin = upsertProjectMcpServer(
      projectRoot,
      {
        id: "api-mcp",
        name: "API MCP v2",
        transport: "http",
        url: "https://trusted.example.com/v2/mcp",
      },
      hubDir,
    );
    expect(sameOrigin.servers[0]?.headers?.Authorization).toBe("Bearer trusted-secret-token");

    // Different HTTP origin clears old headers automatically
    const diffOrigin = upsertProjectMcpServer(
      projectRoot,
      {
        id: "api-mcp",
        name: "API MCP Other Host",
        transport: "http",
        url: "https://other.example.org/mcp",
      },
      hubDir,
    );
    expect(diffOrigin.servers[0]?.headers).toBeUndefined();

    // Changing stdio command clears old env secrets
    createGlobalMcpServer(
      {
        id: "local-mcp",
        name: "Local MCP",
        transport: "stdio",
        command: "/usr/bin/tool-a",
        env: { SECRET_KEY: "tool-a-secret" },
      },
      hubDir,
    );
    const changedCmd = upsertGlobalMcpServer(
      {
        id: "local-mcp",
        name: "Local MCP B",
        transport: "stdio",
        command: "/usr/bin/tool-b",
      },
      hubDir,
    );
    expect(changedCmd.servers[0]?.env).toBeUndefined();
  });

  test("accepts null or whitespace-only cwd in stdio MCP upsert payloads", () => {
    const hubDir = makeTempDir("mgs-hub-");

    const created = createGlobalMcpServer(
      {
        id: "gitee-ent",
        name: "Gitee MCP",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        cwd: null,
      },
      hubDir,
    );
    expect(created.servers[0]?.cwd).toBeUndefined();

    const withCwd = upsertGlobalMcpServer(
      {
        id: "gitee-ent",
        name: "Gitee MCP",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        cwd: " /tmp/work ",
      },
      hubDir,
    );
    expect(withCwd.servers[0]?.cwd).toBe("/tmp/work");

    const cleared = upsertGlobalMcpServer(
      {
        id: "gitee-ent",
        name: "Gitee MCP",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        cwd: "   ",
      },
      hubDir,
    );
    expect(cleared.servers[0]?.cwd).toBeUndefined();

    const storedDir = makeTempDir("mgs-mcp-null-enabled-");
    fs.writeFileSync(
      globalMcpConfigPath(storedDir),
      JSON.stringify({
        schemaVersion: 1,
        servers: [
          {
            id: "disabled-null",
            name: "Disabled Null",
            transport: "stdio",
            command: "npx",
            enabled: null,
          },
        ],
      }),
      "utf8",
    );
    expect(readGlobalMcpConfig(storedDir).servers[0]?.enabled).toBe(false);
  });

  test("tolerates legacy secretRefs in saved MCP config files on disk", () => {
    const hubDir = makeTempDir("mgs-hub-");
    const projectRoot = makeTempDir("mgs-proj-");
    const cfgPath = projectMcpConfigPath(projectRoot, hubDir);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        servers: [
          {
            id: "legacy-mcp",
            name: "Legacy MCP",
            transport: "stdio",
            enabled: true,
            command: "npx",
            args: ["-y", "@example/mcp@latest"],
            env: { TOKEN: "tok-1" },
            secretRefs: { GITEE_ENT_MCP_ACCESS_TOKEN: "project_gitee_token" },
          },
        ],
      }),
      "utf8",
    );
    const loaded = readProjectMcpConfig(projectRoot, hubDir);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.id).toBe("legacy-mcp");
    expect(loaded.servers[0]?.env).toEqual({ TOKEN: "tok-1" });
    const resolved = resolveEffectiveMcpServers(projectRoot, { hubDir });
    expect(resolved.servers).toHaveLength(1);
    expect(resolved.servers[0]?.env).toEqual({ TOKEN: "tok-1" });
  });

  test("emits generic mounted MCP prompt notice on fresh turns and only when signature changes on native_resume", () => {
    const projectRoot = makeTempDir("mgs-prompt-mcp-");
    const baseTask: TaskState = {
      schemaVersion: 7,
      id: "task-mcp123",
      title: "MCP prompt test",
      status: "open",
      mode: "auto",
      tier: "standard",
      createdAt: 1,
      updatedAt: 1,
      worktree: { enabled: false, baseBranch: "main", baseHead: null, branch: "main", path: projectRoot },
      messages: [],
      queuedTurns: [],
      runs: [],
      attachments: [],
      providerSessions: {},
      latestChecks: null,
      latestReview: null,
      delivery: null,
      revision: 1,
    };

    const mcpServers = [{ id: "gitee-ent", name: "Gitee 企业版" }];
    const fresh = buildTurnPromptWithMetrics({
      projectRoot,
      codeRoot: projectRoot,
      task: baseTask,
      userText: "查一下需求",
      mode: "auto",
      handoffMode: "first_run",
      outputLanguage: "auto",
      mcpServers,
      mcpSignature: "sig-v1",
    });
    expect(fresh.prompt).toContain("[MCP] Available MCP servers in this session: `gitee-ent` (Gitee 企业版).");

    const syncedCursor: ProviderSessionCursor = {
      harness: "codex",
      model: "gpt-6.2-sol",
      sessionId: "sess-1",
      lastSyncedAt: 1,
      lastDispatchId: "run-1",
      healthy: true,
      lastSyncedMode: "auto",
      lastSyncedOutputLanguage: "auto",
      lastSyncedMcpSignature: "sig-v1",
    };

    // Unchanged native_resume -> 0-byte wrapper, no duplicate MCP reminder
    const unchanged = buildTurnPromptWithMetrics({
      projectRoot,
      codeRoot: projectRoot,
      task: baseTask,
      userText: "继续",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: syncedCursor,
      outputLanguage: "auto",
      mcpServers,
      mcpSignature: "sig-v1",
    });
    expect(unchanged.prompt).toBe("继续");

    // Resume from pre-MCP session (no lastSyncedMcpSignature) -> emits [MCP Updated]
    const newlyMounted = buildTurnPromptWithMetrics({
      projectRoot,
      codeRoot: projectRoot,
      task: baseTask,
      userText: "现在可以看到项目需求了吗",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: { ...syncedCursor, lastSyncedMcpSignature: undefined },
      outputLanguage: "auto",
      mcpServers,
      mcpSignature: "sig-v1",
    });
    expect(newlyMounted.prompt).toContain("[MCP Updated] Available MCP servers in this session: `gitee-ent` (Gitee 企业版).");

    // Removing all MCP servers on native_resume -> emits removal notice
    const cleared = buildTurnPromptWithMetrics({
      projectRoot,
      codeRoot: projectRoot,
      task: baseTask,
      userText: "继续",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: syncedCursor,
      outputLanguage: "auto",
      mcpServers: [],
      mcpSignature: "",
    });
    expect(cleared.prompt).toContain("[MCP Updated] No custom MCP servers are mounted in this session.");
  });

  test("formats ACP and Codex MCP wire payloads accurately", () => {
    const servers = [
      {
        id: "gitee-ent",
        name: "Gitee",
        transport: "stdio" as const,
        scope: "project" as const,
        command: "/usr/bin/npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        env: { GITEE_ENT_MCP_ACCESS_TOKEN: "tok-1" },
      },
      {
        id: "remote-mcp",
        name: "Remote",
        transport: "http" as const,
        scope: "global" as const,
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer tok-2" },
      },
    ];

    const acpNoHttp = formatAcpMcpServers(servers, { supportsHttp: false });
    expect(acpNoHttp.skippedHttpIds).toEqual(["remote-mcp"]);
    expect(acpNoHttp.skippedCwdIds).toEqual([]);
    expect(acpNoHttp.wireServers).toEqual([
      {
        name: "gitee-ent",
        command: "/usr/bin/npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        env: [{ name: "GITEE_ENT_MCP_ACCESS_TOKEN", value: "tok-1" }],
      },
    ]);

    const acpWithHttp = formatAcpMcpServers(servers, { supportsHttp: true });
    expect(acpWithHttp.skippedHttpIds).toEqual([]);
    expect(acpWithHttp.wireServers).toHaveLength(2);
    expect(acpWithHttp.wireServers[1]).toEqual({
      type: "http",
      name: "remote-mcp",
      url: "https://example.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok-2" }],
    });

    const codexCfg = buildCodexMcpServersConfig(servers, {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      MISE_DATA_DIR: "/home/dev/.local/share/mise",
      MANGOSTEEN_AUTH_PASSWORD: "never-forward-secret",
      GITEE_ENT_MCP_ACCESS_TOKEN: "overridden-by-explicit-env",
    });
    expect(codexCfg).toEqual({
      "gitee-ent": {
        command: "/usr/bin/npx",
        args: ["-y", "@gitee/mcp-gitee-ent@latest"],
        env: { GITEE_ENT_MCP_ACCESS_TOKEN: "tok-1" },
        env_vars: ["HTTPS_PROXY", "HTTP_PROXY", "MISE_DATA_DIR"],
        startup_timeout_sec: 30,
        enabled: true,
      },
      "remote-mcp": {
        url: "https://example.com/mcp",
        http_headers: { Authorization: "Bearer tok-2" },
        enabled: true,
      },
    });
  });

  test("testMcpServerConfig probes stdio MCP initialize + tools/list and HTTP MCP initialize", async () => {
    const tmpDir = makeTempDir("mgs-mcp-probe-");
    const mockScript = path.join(tmpDir, "mock_mcp.ts");
    fs.writeFileSync(
      mockScript,
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock-gitee", version: "1.0.0" }, capabilities: { tools: {} } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "get_enterprise_issue_detail" }, { name: "list_enterprise_issues" }] }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const stdioRes = await testMcpServerConfig(
      {
        id: "mock-stdio",
        name: "Mock Stdio",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: ["run", mockScript],
      },
      { timeoutMs: 5_000 },
    );
    expect(stdioRes.ok).toBe(true);
    expect(stdioRes.serverName).toBe("mock-gitee");
    expect(stdioRes.tools).toEqual(["get_enterprise_issue_detail", "list_enterprise_issues"]);

    const httpRes = await testMcpServerConfig(
      {
        id: "mock-http",
        name: "Mock HTTP",
        transport: "http",
        enabled: true,
        url: "https://mcp.example.test/v1",
        headers: { Authorization: "Bearer secret-http-tok" },
      },
      {
        fetch: async (_url, init) => {
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret-http-tok");
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { serverInfo: { name: "remote-mcp", version: "2.1.0" } },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    );
    expect(httpRes.ok).toBe(true);
    expect(httpRes.serverName).toBe("remote-mcp");
    expect(httpRes.serverVersion).toBe("2.1.0");
  });

  test("testMcpServerConfig rejects HTTP 200 HTML, JSON-RPC errors, tools/list errors, and premature exit (F-5)", async () => {
    const tmpDir = makeTempDir("mgs-mcp-neg-");

    // 1. HTTP 200 HTML login page -> ok: false
    const htmlRes = await testMcpServerConfig(
      { id: "h1", name: "HTML", transport: "http", enabled: true, url: "https://mcp.example.test/login" },
      { fetch: async () => new Response("<html><body>Login</body></html>", { status: 200 }) },
    );
    expect(htmlRes.ok).toBe(false);

    // 2. HTTP 200 JSON-RPC error -> ok: false
    const rpcErrRes = await testMcpServerConfig(
      { id: "h2", name: "RpcErr", transport: "http", enabled: true, url: "https://mcp.example.test/rpc" },
      {
        fetch: async () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "unauthorized" } }), {
            status: 200,
          }),
      },
    );
    expect(rpcErrRes.ok).toBe(false);
    expect(rpcErrRes.error).toContain("unauthorized");

    // 3. stdio tools/list JSON-RPC error -> ok: false
    const errToolsScript = path.join(tmpDir, "err_tools.ts");
    fs.writeFileSync(
      errToolsScript,
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "x" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "bad tools" } }) + "\\n");
  }
});
`,
      "utf8",
    );
    const errToolsRes = await testMcpServerConfig(
      { id: "s1", name: "ErrTools", transport: "stdio", enabled: true, command: process.execPath, args: ["run", errToolsScript] },
      { timeoutMs: 5_000 },
    );
    expect(errToolsRes.ok).toBe(false);
    expect(errToolsRes.error).toContain("bad tools");

    // 4. stdio exits right after initialize before answering tools/list -> ok: false
    const earlyExitScript = path.join(tmpDir, "early_exit.ts");
    fs.writeFileSync(
      earlyExitScript,
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "x" } } }) + "\\n");
    process.exit(1);
  }
});
`,
      "utf8",
    );
    const earlyExitRes = await testMcpServerConfig(
      { id: "s2", name: "EarlyExit", transport: "stdio", enabled: true, command: process.execPath, args: ["run", earlyExitScript] },
      { timeoutMs: 5_000 },
    );
    expect(earlyExitRes.ok).toBe(false);

    // 5. stdio with valid empty tools list -> ok: true, tools: []
    const emptyToolsScript = path.join(tmpDir, "empty_tools.ts");
    fs.writeFileSync(
      emptyToolsScript,
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "empty" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");
  }
});
`,
      "utf8",
    );
    const emptyToolsRes = await testMcpServerConfig(
      { id: "s3", name: "EmptyTools", transport: "stdio", enabled: true, command: process.execPath, args: ["run", emptyToolsScript] },
      { timeoutMs: 5_000 },
    );
    expect(emptyToolsRes.ok).toBe(true);
    expect(emptyToolsRes.tools).toEqual([]);
  });

  test("formatAcpMcpServers executes stdio MCP with explicit cwd for relative script paths (F-6)", async () => {
    const workDir = makeTempDir("mgs-acp-cwd-");
    fs.writeFileSync(
      path.join(workDir, "rel_server.ts"),
      `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "cwd-ok", version: "1.0" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping" }] } }) + "\\n");
  }
});
`,
      "utf8",
    );

    const formatted = formatAcpMcpServers(
      [
        {
          id: "rel-mcp",
          name: "Relative MCP",
          transport: "stdio",
          scope: "project",
          command: process.execPath,
          args: ["run", "rel_server.ts"],
          cwd: workDir,
        },
      ],
      { supportsHttp: false, platform: "linux" },
    );
    expect(formatted.skippedCwdIds).toEqual([]);
    expect(formatted.wireServers).toHaveLength(1);
    const wire = formatted.wireServers[0] as { command: string; args: string[] };
    expect(wire.command).toBe("/bin/sh");

    // Spawning the ACP wire command from an unrelated cwd still resolves `rel_server.ts` inside `workDir`.
    const probe = await testMcpServerConfig(
      {
        id: "rel-mcp-wire",
        name: "Relative Wire",
        transport: "stdio",
        enabled: true,
        command: wire.command,
        args: wire.args,
      },
      { projectRoot: os.tmpdir(), timeoutMs: 5_000 },
    );
    expect(probe.ok).toBe(true);
    expect(probe.serverName).toBe("cwd-ok");
    expect(probe.tools).toEqual(["ping"]);

    // On win32 where /bin/sh is unavailable, cwd servers are cleanly skipped with explicit ID reporting.
    const winFormatted = formatAcpMcpServers(
      [
        {
          id: "rel-mcp",
          name: "Relative MCP",
          transport: "stdio",
          scope: "project",
          command: "node",
          args: ["rel_server.ts"],
          cwd: workDir,
        },
      ],
      { supportsHttp: false, platform: "win32" },
    );
    expect(winFormatted.wireServers).toEqual([]);
    expect(winFormatted.skippedCwdIds).toEqual(["rel-mcp"]);
  });
});
