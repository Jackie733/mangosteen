import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { PreviewManager } from "../../src/hub/preview.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-mcp-api-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("Project & Global MCP Server APIs", () => {
  test("manages project & global MCP servers via API and redacts secret env/headers", async () => {
    const repoRoot = makeTempRepo();
    await initProject(repoRoot, { name: "Demo App" });
    const reg = registerHubProject(repoRoot).project;

    const executor = new HubExecutor({
      harnessProbe: async () => [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const qs = `?project=${encodeURIComponent(reg.id)}`;

    // 1. Add global MCP
    const putGlobal = await fetch(`${server.url}/api/hub/mcp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "global-http",
        name: "Global HTTP",
        transport: "http",
        url: "https://mcp.example.com/v1",
        headers: { Authorization: "Bearer super-secret-hdr" },
      }),
    });
    expect(putGlobal.status).toBe(200);
    const putGlobalText = await putGlobal.text();
    expect(putGlobalText).not.toContain("super-secret-hdr");
    expect(JSON.parse(putGlobalText).servers[0].headerKeys).toEqual(["Authorization"]);

    // 2. Add project stdio MCP with secret env
    const putProj = await fetch(`${server.url}/api/project/mcp${qs}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "proj-stdio",
        name: "Project Stdio",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@example/mcp@latest"],
        env: { API_TOKEN: "proj-secret-tok-123" },
      }),
    });
    expect(putProj.status).toBe(200);
    const putProjText = await putProj.text();
    expect(putProjText).not.toContain("proj-secret-tok-123");
    expect(JSON.parse(putProjText).servers[0].envKeys).toEqual(["API_TOKEN"]);

    // 3. Project MCP GET returns both project servers and inherited global servers
    const projMcp = await (await fetch(`${server.url}/api/project/mcp${qs}`)).json();
    expect(projMcp.servers.map((s: { id: string }) => s.id)).toEqual(["proj-stdio"]);
    expect(projMcp.globalServers.map((s: { id: string }) => s.id)).toEqual(["global-http"]);

    // 4. Delete both
    expect((await fetch(`${server.url}/api/project/mcp/proj-stdio${qs}`, { method: "DELETE" })).status).toBe(200);
    expect((await fetch(`${server.url}/api/hub/mcp/global-http`, { method: "DELETE" })).status).toBe(200);

    // 5. POST create rejects duplicate ID with 409 conflict
    const firstCreate = await fetch(`${server.url}/api/project/mcp${qs}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "dup-id", name: "Dup", transport: "http", url: "https://a.example.com/mcp" }),
    });
    expect(firstCreate.status).toBe(201);
    const dupCreate = await fetch(`${server.url}/api/project/mcp${qs}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "dup-id", name: "Dup2", transport: "http", url: "https://b.example.com/mcp" }),
    });
    expect(dupCreate.status).toBe(409);
  });

  test("allows authenticated non-local project MCP management", async () => {
    const repoRoot = makeTempRepo();
    await initProject(repoRoot, { name: "Demo App" });

    const executor = new HubExecutor({
      harnessProbe: async () => [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const handleProjectApi = createProjectApiHandler({
      executor,
      previewManager: new PreviewManager(),
      broadcastUi: () => {},
    });

    const sampleServer = {
      id: "demo-mcp",
      name: "Demo MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp@latest"],
    };

    const createRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sampleServer),
      }),
      new URL("http://127.0.0.1:4318/api/project/mcp"),
      repoRoot,
      { isLocal: false },
    );
    expect(createRes?.status).toBe(201);

    const updateRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/mcp", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...sampleServer, enabled: false }),
      }),
      new URL("http://127.0.0.1:4318/api/project/mcp"),
      repoRoot,
      { isLocal: false },
    );
    expect(updateRes?.status).toBe(200);

    const deleteRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/mcp/demo-mcp", { method: "DELETE" }),
      new URL("http://127.0.0.1:4318/api/project/mcp/demo-mcp"),
      repoRoot,
      { isLocal: false },
    );
    expect(deleteRes?.status).toBe(200);
  });
});
