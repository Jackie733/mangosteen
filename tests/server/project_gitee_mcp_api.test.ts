import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject, projectMetaPath } from "../../src/core/engine.ts";
import type { GiteeFetchFn } from "../../src/core/gitee.ts";
import { buildGiteeEntMcpPreset } from "../../src/core/mcp_types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { PreviewManager } from "../../src/hub/preview.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
const prevGiteeEnv = process.env.GITEE_ENT_MCP_ACCESS_TOKEN;

function makeTempGiteeRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-gitee-mcp-api-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;
  delete process.env.GITEE_ENT_MCP_ACCESS_TOKEN;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "git@gitee.com:acme/demo-app.git"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  if (prevGiteeEnv === undefined) delete process.env.GITEE_ENT_MCP_ACCESS_TOKEN;
  else process.env.GITEE_ENT_MCP_ACCESS_TOKEN = prevGiteeEnv;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("Project Gitee & Project/Global MCP Server APIs", () => {
  test("manages per-project Gitee token safely without leaking into project.json or HTTP responses", async () => {
    const repoRoot = makeTempGiteeRepo();
    await initProject(repoRoot, { name: "Demo App", privacyMode: "tracked" });
    const reg = registerHubProject(repoRoot).project;

    const mockFetch: GiteeFetchFn = async (url, init) => {
      const parsed = new URL(String(url));
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth !== "Bearer gitee-proj-secret-999") {
        return new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401 });
      }
      if (parsed.pathname === "/enterprises/users") {
        return new Response(JSON.stringify({ id: 7, login: "tsien", name: "Tsien" }), { status: 200 });
      }
      if (parsed.pathname === "/enterprises/list") {
        return new Response(JSON.stringify({ total_count: 1, data: [{ id: 100, path: "acme" }] }), { status: 200 });
      }
      if (parsed.pathname === "/enterprises/100/projects") {
        return new Response(
          JSON.stringify({ total_count: 1, data: [{ id: 200, path_with_namespace: "acme/demo-app" }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
    };

    const executor = new HubExecutor({
      harnessProbe: async () => [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: true,
      executor,
      giteeDeps: { fetch: mockFetch },
    });
    handles.push(server);

    const qs = `?project=${encodeURIComponent(reg.id)}`;

    // 1. Initial status detects origin repo and reports no token; never leaks remoteUrl credentials
    const status1Raw = await (await fetch(`${server.url}/api/project/gitee/status${qs}`)).text();
    const status1 = JSON.parse(status1Raw);
    expect(status1.detectedRepo).toBe("acme/demo-app");
    expect(status1.detectedEnterprise).toBe("acme");
    expect("remoteUrl" in status1).toBe(false);
    expect(status1.tokenSource).toBe("none");
    expect(status1.projectTokenSet).toBe(false);

    // 2. Save per-project token
    const saveTokenRes = await fetch(`${server.url}/api/project/gitee/token${qs}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "gitee-proj-secret-999" }),
    });
    expect(saveTokenRes.status).toBe(200);
    const saveTokenText = await saveTokenRes.text();
    expect(saveTokenText).not.toContain("gitee-proj-secret-999");
    expect(JSON.parse(saveTokenText)).toMatchObject({
      ok: true,
      tokenSource: "project",
      projectTokenSet: true,
    });

    // Ensure token NEVER entered tracked project.json
    const projectJsonRaw = fs.readFileSync(projectMetaPath(repoRoot), "utf8");
    expect(projectJsonRaw).not.toContain("gitee-proj-secret-999");

    // 3. Test connection uses saved project token
    const testRes = await (
      await fetch(`${server.url}/api/project/gitee/test${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).json();
    expect(testRes.status.ready).toBe(true);
    expect(testRes.status.account).toBe("tsien");
    expect(testRes.status.repoAccessible).toBe(true);

    // 4. Clear project token
    const clearRes = await (
      await fetch(`${server.url}/api/project/gitee/token${qs}`, { method: "DELETE" })
    ).json();
    expect(clearRes.projectTokenSet).toBe(false);
    expect(clearRes.tokenSource).toBe("none");
  });

  test("manages project & global MCP servers via API and redacts secret env/headers", async () => {
    const repoRoot = makeTempGiteeRepo();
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

    // 2. Add project Gitee preset MCP
    const putProj = await fetch(`${server.url}/api/project/mcp${qs}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildGiteeEntMcpPreset()),
    });
    expect(putProj.status).toBe(200);

    // 3. Project MCP GET returns both project servers and inherited global servers
    const projMcp = await (await fetch(`${server.url}/api/project/mcp${qs}`)).json();
    expect(projMcp.servers.map((s: { id: string }) => s.id)).toEqual(["gitee-ent"]);
    expect(projMcp.globalServers.map((s: { id: string }) => s.id)).toEqual(["global-http"]);
    expect(projMcp.giteeTokenAvailable).toBe(false);

    // 4. Delete both
    expect((await fetch(`${server.url}/api/project/mcp/gitee-ent${qs}`, { method: "DELETE" })).status).toBe(200);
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

  test("allows authenticated non-local project MCP management and strips embedded remote URL credentials (F-3)", async () => {
    const repoRoot = makeTempGiteeRepo();
    execFileSync(
      "git",
      ["remote", "set-url", "origin", "https://alice:super-secret-remote-pw@gitee.com/acme/demo-app.git"],
      { cwd: repoRoot, stdio: "ignore" },
    );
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

    // F-3: Gitee status never leaks embedded HTTPS remote URL credentials
    const statusRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/gitee/status"),
      new URL("http://127.0.0.1:4318/api/project/gitee/status"),
      repoRoot,
      { isLocal: false },
    );
    expect(statusRes?.status).toBe(200);
    const statusText = await statusRes!.text();
    expect(statusText).not.toContain("super-secret-remote-pw");
    expect(JSON.parse(statusText).detectedRepo).toBe("acme/demo-app");

    // Authenticated non-local sessions (e.g. Desktop/LAN behind gateway auth) can manage project MCP servers
    const createRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildGiteeEntMcpPreset()),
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
        body: JSON.stringify({ ...buildGiteeEntMcpPreset(), enabled: false }),
      }),
      new URL("http://127.0.0.1:4318/api/project/mcp"),
      repoRoot,
      { isLocal: false },
    );
    expect(updateRes?.status).toBe(200);

    const deleteRes = await handleProjectApi(
      new Request("http://127.0.0.1:4318/api/project/mcp/gitee-ent", { method: "DELETE" }),
      new URL("http://127.0.0.1:4318/api/project/mcp/gitee-ent"),
      repoRoot,
      { isLocal: false },
    );
    expect(deleteRes?.status).toBe(200);
  });
});
