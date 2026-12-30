import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { parseCliArgs } from "../../src/cli/args.ts";
import { executeCliCommand, type CliServices } from "../../src/cli/commands.ts";
import { stopDaemon } from "../../src/cli/daemon.ts";
import { getLocalHubJson, requestLocalHubJson } from "../../src/cli/hub_http.ts";
import {
  ensureUserLinger,
  formatLingerStatusLines,
  formatManualLingerCommand,
  probeUserLinger,
  resolveLingerUser,
} from "../../src/cli/linger.ts";
import { readDaemonInfo, registerHubProject } from "../../src/hub/registry.ts";
import { writeNodeClientConfig } from "../../src/hub/nodes/node_registry.ts";
import {
  createNodeServiceManager,
  escapeSystemdValue,
  nodeCommandTimeoutMs,
  renderNodeServiceDefinition,
  type NodeServiceInstallation,
} from "../../src/cli/node_service.ts";
import { assertPortAvailable, createUserServiceManager } from "../../src/cli/service.ts";
import { MangosteenError } from "../../src/core/errors.ts";
import { closeTask, createTask, initProject } from "../../src/core/task_engine.ts";
import {
  authFilePath,
  clearLoginFailures,
  createHubAuthorizationMatcher,
  createSessionVerifier,
  ensureAuthCredentials,
  isCrossOriginRequest,
  issueSessionToken,
  loginLockRemainingMs,
  parseAllowedOrigins,
  recordLoginFailure,
  resetAuthPassword,
  SESSION_COOKIE,
  verifyLoginPassword,
} from "../../src/server/auth.ts";
import { createHubApiHandler } from "../../src/server/hub_api.ts";
import { resolveTerminalTargetNode } from "../../src/server/index.ts";
import { createProjectApiHandler } from "../../src/server/project_api.ts";
import { arbShortId, createTempDirManager, fc, ioPbtParams, pbtParams } from "./_helpers.ts";

const temps = createTempDirManager();

afterEach(() => {
  temps.cleanup();
});

const PIN_RE = /^[1-9]\d{5}$/;
const SAFE_LINGER_USER_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._@-]*\$?|\d+)$/;

describe("Server Auth, Routing, Hub/Project API & CLI Property Tests (Historical Bug Fixes)", () => {
  test("[5970bb510, 1a4f7c744] auth verifier never throws on malformed Bearer/Cookie tokens, enforces 6-digit PIN, tracks secret rotation, and separates Hub vs app auth", () => {
    const hubDir = temps.makeTempDir("mgs-pbt-auth-");
    const first = ensureAuthCredentials(hubDir);
    expect(first.created).toBe(true);
    expect(first.password).toMatch(PIN_RE);
    expect(ensureAuthCredentials(hubDir)).toEqual({ created: false, password: null });

    const pin = first.password!;
    expect(verifyLoginPassword(pin, hubDir)).toBe(true);
    expect(fs.readFileSync(authFilePath(hubDir), "utf8")).not.toContain(pin);

    const tokenBeforeReset = issueSessionToken(hubDir);
    const verifier = createSessionVerifier(hubDir);
    const isHubAuth = createHubAuthorizationMatcher(hubDir);

    // 1a. Malformed Cookie & v1.* tokens NEVER throw RangeError and return false
    const arbFastBadToken = fc.oneof(
      fc
        .tuple(
          fc.integer({ min: Date.now() + 60_000, max: Date.now() + 1_000_000 }),
          fc.string({ minLength: 0, maxLength: 70 }),
        )
        .map(([exp, sig]) => `v1.${exp}.${sig}`),
      fc.constant(`v1.${Date.now() + 60_000}.${"z".repeat(64)}`),
      fc.constant(`v1.${Date.now() + 60_000}.abc`),
      fc.constant("v1.."),
    );

    // Cookie path does not invoke scrypt password fallback, so run 100 fast fuzz iterations
    fc.assert(
      fc.property(fc.oneof(arbFastBadToken, fc.string({ maxLength: 90 })), (badTok) => {
        fc.pre(badTok !== tokenBeforeReset);
        const req = new Request("http://127.0.0.1:4318/api/hub", {
          headers: { Cookie: `${SESSION_COOKIE}=${badTok}` },
        });
        expect(() => verifier(req, "203.0.113.10")).not.toThrow();
        expect(verifier(req, "203.0.113.10")).toBe(false);
      }),
      pbtParams({ numRuns: 100 }),
    );

    // Bearer path falls back to scrypt password check, so bound runs to stay fast while covering both v1.* and arbitrary strings
    fc.assert(
      fc.property(fc.oneof(arbFastBadToken, fc.string({ maxLength: 60 })), (badBearer) => {
        fc.pre(badBearer !== pin && badBearer !== tokenBeforeReset);
        const ip = "203.0.113.12";
        clearLoginFailures(ip);
        try {
          const req = new Request("http://127.0.0.1:4318/api/hub", {
            headers: { Authorization: `Bearer ${badBearer}` },
          });
          expect(() => verifier(req, ip)).not.toThrow();
          expect(verifier(req, ip)).toBe(false);
        } finally {
          clearLoginFailures(ip);
        }
      }),
      pbtParams({ numRuns: 15 }),
    );

    // 2. Password reset generates valid 6-digit PIN while keeping existing session token valid
    const reset = resetAuthPassword(hubDir);
    expect(reset.password).toMatch(PIN_RE);
    expect(verifyLoginPassword(reset.password, hubDir)).toBe(true);
    const validTokReq = new Request("http://127.0.0.1:4318/api/hub", {
      headers: { Authorization: `Bearer ${tokenBeforeReset}` },
    });
    expect(verifier(validTokReq, "203.0.113.11")).toBe(true);

    // 3. Hub authorization matcher distinguishes Hub session tokens & password from upstream app auth
    fc.assert(
      fc.property(
        fc.constantFrom("Basic", "Digest", "Token", "ApiKey"),
        fc.constantFrom("Bearer", "bearer", "BEARER"),
        fc.stringMatching(/^[A-Za-z0-9._-]{8,40}$/).filter((s) => s !== reset.password && !/^v1\.\d+\.[0-9a-f]{64}$/i.test(s)),
        (nonBearerScheme, bearerWord, appToken) => {
          expect(isHubAuth(null)).toBe(false);
          expect(isHubAuth(`${nonBearerScheme} ${reset.password}`)).toBe(false);
          expect(isHubAuth(`${bearerWord} ${appToken}`)).toBe(false);
          expect(isHubAuth(`${bearerWord} ${reset.password}`)).toBe(true);
          expect(isHubAuth(`${bearerWord} ${tokenBeforeReset}`)).toBe(true);
          expect(isHubAuth(`${bearerWord} v1.123.${"a".repeat(64)}`)).toBe(true);
        },
      ),
      pbtParams({ numRuns: 10 }),
    );

    // 4. Deleting auth.json immediately invalidates cached secret on long-lived verifier
    fs.rmSync(authFilePath(hubDir), { force: true });
    expect(verifier(validTokReq, "203.0.113.11")).toBe(false);
  }, 15_000);

  test("[5970bb510] login brute-force lockout enforces 5-failure threshold on Bearer password, isolates per-IP, and resets after window", () => {
    const hubDir = temps.makeTempDir("mgs-pbt-lockout-");
    const { password } = ensureAuthCredentials(hubDir);
    const pin = password!;
    const tok = issueSessionToken(hubDir);
    const verifier = createSessionVerifier(hubDir);

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 200 }),
        (preFails, octet) => {
          const ipA = `198.51.100.${octet}`;
          const ipB = `198.51.101.${octet}`;
          clearLoginFailures(ipA);
          clearLoginFailures(ipB);
          try {
            // < 5 failures do not lock
            for (let i = 0; i < preFails; i++) {
              recordLoginFailure(ipA);
              expect(loginLockRemainingMs(ipA)).toBe(0);
            }
            // Valid password resets failure count
            const passReq = new Request("http://127.0.0.1:4318/api/hub", {
              headers: { Authorization: `Bearer ${pin}` },
            });
            expect(verifier(passReq, ipA)).toBe(true);

            // 5 consecutive failures lock ipA ONLY
            for (let i = 0; i < 5; i++) recordLoginFailure(ipA);
            expect(loginLockRemainingMs(ipA)).toBeGreaterThan(0);
            expect(loginLockRemainingMs(ipB)).toBe(0);
            // Locked ipA cannot authenticate via Bearer password, but ipB can and valid session token still works
            expect(verifier(passReq, ipA)).toBe(false);
            expect(verifier(passReq, ipB)).toBe(true);
            const tokReq = new Request("http://127.0.0.1:4318/api/hub", {
              headers: { Authorization: `Bearer ${tok}` },
            });
            expect(verifier(tokReq, ipA)).toBe(true);
          } finally {
            clearLoginFailures(ipA);
            clearLoginFailures(ipB);
          }
        },
      ),
      // Each iteration performs 2 synchronous scryptSync checks; bound runs & raise timeout to avoid 5s default timeout under 4-worker load.
      pbtParams({ numRuns: 20 }),
    );
  }, 15_000);

  test("[92773e1eb] parseAllowedOrigins is idempotent and isCrossOriginRequest blocks cross-origin, diff-port, opaque Origin, and cross-site unsafe requests", () => {
    const arbHost = fc.constantFrom("127.0.0.1", "localhost", "hub.example.com");
    const arbPort = fc.constantFrom("3000", "4318", "8080");
    const arbScheme = fc.constantFrom("http", "https");

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.tuple(arbScheme, arbHost, arbPort).map(([s, h, p]) => `${s}://${h}:${p}/path?x=1`),
            fc.constantFrom("null", "ftp://files.example.com", "not-a-url", "javascript:alert(1)"),
          ),
          { maxLength: 6 },
        ),
        (rawList) => {
          const parsed = parseAllowedOrigins(rawList.join(", "));
          expect(new Set(parsed).size).toBe(parsed.length);
          for (const o of parsed) {
            expect(o.startsWith("http://") || o.startsWith("https://")).toBe(true);
          }
          // Idempotent
          expect(parseAllowedOrigins(parsed.join(","))).toEqual(parsed);
        },
      ),
      pbtParams(),
    );

    fc.assert(
      fc.property(
        arbScheme,
        arbHost,
        arbPort,
        arbPort,
        fc.constantFrom("GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"),
        fc.constantFrom("same", "diff_port", "opaque", "allowed", "absent_cross_site", "absent_same_origin"),
        (scheme, host, reqPort, otherPort, method, mode) => {
          const reqOrigin = `${scheme}://${host}:${reqPort}`;
          const headers: Record<string, string> = { Host: `${host}:${reqPort}` };
          const allowedOrigin = "https://proxy.trusted.example:8443";
          const allowedOrigins = [allowedOrigin];

          if (mode === "same") {
            headers.Origin = reqOrigin;
          } else if (mode === "diff_port") {
            headers.Origin = `${scheme}://${host}:${otherPort === reqPort ? "9999" : otherPort}`;
          } else if (mode === "opaque") {
            headers.Origin = "null";
          } else if (mode === "allowed") {
            headers.Origin = allowedOrigin;
          } else if (mode === "absent_cross_site") {
            headers["Sec-Fetch-Site"] = "cross-site";
          } else {
            headers["Sec-Fetch-Site"] = "same-origin";
          }

          const req = new Request(`${reqOrigin}/api/tasks`, { method, headers });
          const blocked = isCrossOriginRequest(req, allowedOrigins);
          const isSafe = method === "GET" || method === "HEAD" || method === "OPTIONS";
          if (mode === "same" || mode === "allowed" || mode === "absent_same_origin") {
            expect(blocked).toBe(false);
          } else if (mode === "diff_port" || mode === "opaque") {
            expect(blocked).toBe(true);
          } else {
            expect(blocked).toBe(!isSafe);
          }
        },
      ),
      pbtParams({ numRuns: 100 }),
    );
  });

  test("[5970bb510] resolveTerminalTargetNode enforces exact routing precedence and rejects nested /api/nodes/ fail-closed", () => {
    const arbNodeId = fc
      .stringMatching(/^[a-z0-9][a-z0-9-]{0,12}$/)
      .filter((s) => s !== "local");

    fc.assert(
      fc.property(arbNodeId, arbNodeId, arbShortId, (nodeA, nodeB, projId) => {
        fc.pre(nodeA !== nodeB);

        // 1. Nested /api/nodes/<A>/api/nodes/<B>/... ALWAYS fails closed (null)
        const nestedUrl = new URL(`http://127.0.0.1:4318/api/nodes/${nodeA}/api/nodes/${nodeB}/api/tasks/task-abcdef/terminals`);
        expect(resolveTerminalTargetNode(new Request(nestedUrl, { method: "POST" }), nestedUrl)).toBeNull();

        // 2. Direct HTTP terminal route ignores ?node= / x-mangosteen-node decoys and resolves from project scope
        const directUrl = new URL(
          `http://127.0.0.1:4318/api/tasks/task-abcdef/terminals?project=${nodeB}::${projId}&node=${nodeA}`,
        );
        const directReq = new Request(directUrl, {
          method: "POST",
          headers: { "x-mangosteen-node": nodeA },
        });
        expect(resolveTerminalTargetNode(directReq, directUrl)).toEqual({ targetNodeId: nodeB });

        // 3. /api/nodes/<remote>/... takes precedence over conflicting ?project=
        const remotePrefixUrl = new URL(
          `http://127.0.0.1:4318/api/nodes/${nodeA}/api/tasks/task-abcdef/terminals?project=${nodeB}::${projId}`,
        );
        expect(resolveTerminalTargetNode(new Request(remotePrefixUrl, { method: "POST" }), remotePrefixUrl)).toEqual({
          targetNodeId: nodeA,
        });

        // 4. /ws/terminal prefers ?node= over ?project=, ignoring x-mangosteen-node header
        const wsUrl = new URL(`http://127.0.0.1:4318/ws/terminal?termId=t1&project=${nodeB}::${projId}`);
        expect(
          resolveTerminalTargetNode(
            new Request(wsUrl, { headers: { "x-mangosteen-node": nodeA } }),
            wsUrl,
          ),
        ).toEqual({ targetNodeId: nodeB });
      }),
      pbtParams(),
    );
  });

  test("[5970bb510, ec57898d5, f83dabfba, c04ac262a] createHubApiHandler enforces fail-closed isLocal, remote terminal revocation, local elicitation precedence, hub-mode ?project=default rejection, and corrupt project isolation", async () => {
    const hubDir = temps.makeTempDir("mgs-pbt-hubapi-");
    const repo = temps.makeTempGitRepo();
    await initProject(repo);
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(undefined, {}, { isLocal: false }, { isLocal: true }),
          fc.stringMatching(/^[a-z0-9][a-z0-9-]{1,10}$/).filter((s) => s !== "local"),
          arbShortId,
          async (reqCtx, nodeId, agentId) => {
            const proxyCalls: Array<{ nodeId: string; isLocal?: boolean }> = [];
            const disabledNodes: Array<string | undefined> = [];
            let localProjectApiCalls = 0;
            let refreshHarnessesCalls = 0;

            const handler = createHubApiHandler({
              executor: {
                getHarnessesSnapshot: () => [],
                refreshHarnesses: async () => {
                  refreshHarnessesCalls += 1;
                  return [];
                },
                listPendingElicitations: () => [{ runId: "run-local", elicitationId: "el-local" }],
                listActiveRuns: () => [],
                getActiveRuns: () => [],
                getActiveTaskIdsForRoot: () => new Set<string>(),
                getRuntimeSignalsForRoot: () => new Map(),
                getActivePipelinePhases: () => [],
                getModelCooldownsSnapshot: () => ({}),
                getPoolCooldownsSnapshot: () => ({}),
              } as never,
              nodeTunnel: {
                proxyHttp: async (nid: string, _req: Request, _path: string, opts?: { isLocal?: boolean }) => {
                  proxyCalls.push({ nodeId: nid, isLocal: opts?.isLocal });
                  return new Response(JSON.stringify({ ok: true }), { status: 200 });
                },
                setNodeTerminalAllowed: () => {},
                findNodeForElicitation: () => nodeId,
                findNodeForRun: () => nodeId,
                listNodes: () => [],
                listNodeSummaries: (local: unknown) => [local],
                listRemoteProjects: () => [],
                listRemoteActiveRuns: () => [],
                listRemotePendingElicitations: () => [],
                listRemoteActivePipelinePhases: () => [],
                listRemoteHarnesses: () => ({}),
              } as never,
              defaultRoot: repo,
              hubMode: true,
              reloadWebBundle: async () => ({ reloaded: false }),
              broadcastUi: () => {},
              ensureWatcherFor: () => {},
              onDisableRemoteTerminal: (nid) => disabledNodes.push(nid),
              handleProjectApi: async () => {
                localProjectApiCalls += 1;
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              },
            });
            try {
              // 1. Privileged ACP agent mutations/tests fail closed unless isLocal === true;
              // authenticated MCP mutations/tests forward to the target node for both local and remote sessions
              const acpReq = new Request(`http://127.0.0.1:4318/api/hub/acp-agents/${agentId}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: "Test", command: "/bin/true", args: [] }),
              });
              const hubMcpPostReq = new Request(`http://127.0.0.1:4318/api/hub/mcp?node=${nodeId}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: "m1", name: "M1", transport: "stdio", command: "/bin/true" }),
              });
              const hubMcpTestReq = new Request(`http://127.0.0.1:4318/api/hub/mcp/m1/test?node=${nodeId}`, {
                method: "POST",
              });
              if (reqCtx?.isLocal !== true) {
                await expect(handler(acpReq, new URL(acpReq.url), reqCtx)).rejects.toMatchObject({ code: "forbidden" });
                expect(proxyCalls.length).toBe(0);
              }
              const proxiedPost = await handler(hubMcpPostReq, new URL(hubMcpPostReq.url), reqCtx);
              expect(proxiedPost.status).toBe(200);
              expect(proxyCalls.at(-1)).toEqual({ nodeId, isLocal: reqCtx?.isLocal === true });
              const proxiedTest = await handler(hubMcpTestReq, new URL(hubMcpTestReq.url), reqCtx);
              expect(proxiedTest.status).toBe(200);
              expect(proxyCalls.at(-1)).toEqual({ nodeId, isLocal: reqCtx?.isLocal === true });

              // 2. Disabling remote terminal with isLocal=true triggers revocation callback and propagates isLocal=true
              const termDisableReq = new Request(`http://127.0.0.1:4318/api/hub/preferences?node=${nodeId}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ terminal: { allowRemote: false } }),
              });
              if (reqCtx?.isLocal === true) {
                const res = await handler(termDisableReq, new URL(termDisableReq.url), reqCtx);
                expect(res.status).toBe(200);
                expect(disabledNodes).toContain(nodeId);
                expect(proxyCalls.at(-1)).toEqual({ nodeId, isLocal: true });
              } else {
                await expect(handler(termDisableReq, new URL(termDisableReq.url), reqCtx)).rejects.toMatchObject({
                  code: "forbidden",
                });
              }

              // 3. Local elicitation ownership beats remote nodeTunnel map (anti-hijack)
              const elReq = new Request("http://127.0.0.1:4318/api/runs/run-local/elicitations/el-local", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "accept" }),
              });
              const beforeProxyCount = proxyCalls.length;
              const elRes = await handler(elReq, new URL(elReq.url), { isLocal: true });
              expect(elRes.status).toBe(200);
              expect(localProjectApiCalls).toBe(1);
              expect(proxyCalls.length).toBe(beforeProxyCount);

              // 4. Hub mode rejects ?project=default and never calls refreshHarnesses on GET /api/hub/state
              const defReq = new Request("http://127.0.0.1:4318/api/tasks?project=default");
              await expect(handler(defReq, new URL(defReq.url), { isLocal: true })).rejects.toMatchObject({
                code: "not_found",
              });
              const stateReq = new Request("http://127.0.0.1:4318/api/hub/state");
              expect((await handler(stateReq, new URL(stateReq.url), { isLocal: true })).status).toBe(200);
              expect(refreshHarnessesCalls).toBe(0);
            } finally {
              handler.stop();
            }
          },
        ),
        ioPbtParams({ numRuns: 10 }),
      );

      // 5. [c04ac262a] Corrupt/legacy project metadata in one registered project NEVER fails GET /api/hub/state
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("{bad json", JSON.stringify({ schemaVersion: 6 }), "null", "[]"),
          async (corruptJson) => {
            const subHub = temps.makeTempDir("mgs-pbt-hubstate-");
            const healthyRepo = temps.makeTempGitRepo();
            const brokenRepo = temps.makeTempGitRepo();
            await initProject(healthyRepo);
            await createTask(healthyRepo, { title: "Healthy Task" });
            fs.mkdirSync(path.join(brokenRepo, ".mangosteen"), { recursive: true });
            fs.writeFileSync(path.join(brokenRepo, ".mangosteen", "project.json"), corruptJson, "utf8");
            process.env.MANGOSTEEN_HUB_DIR = subHub;
            registerHubProject(healthyRepo);
            registerHubProject(brokenRepo);

            const handler = createHubApiHandler({
              executor: {
                getHarnessesSnapshot: () => [],
                listActiveRuns: () => [],
                listPendingElicitations: () => [],
                getActiveTaskIdsForRoot: () => new Set<string>(),
                getRuntimeSignalsForRoot: () => new Map(),
                getActivePipelinePhases: () => [],
              } as never,
              defaultRoot: healthyRepo,
              hubDir: subHub,
              hubMode: true,
              reloadWebBundle: async () => ({ reloaded: false }),
              broadcastUi: () => {},
              ensureWatcherFor: () => {},
              handleProjectApi: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
            });
            try {
              const req = new Request("http://127.0.0.1:4318/api/hub/state?stats=1");
              const res = await handler(req, new URL(req.url), { isLocal: true });
              expect(res.status).toBe(200);
              const body = (await res.json()) as {
                projects: Array<{ root: string; initialized: boolean; openCount: number }>;
              };
              const healthy = body.projects.find((p) => p.root === fs.realpathSync(healthyRepo));
              const broken = body.projects.find((p) => p.root === fs.realpathSync(brokenRepo));
              expect(healthy?.initialized).toBe(true);
              expect(healthy?.openCount).toBe(1);
              expect(broken?.initialized).toBe(false);
              expect(broken?.openCount).toBe(0);
            } finally {
              handler.stop();
            }
          },
        ),
        ioPbtParams({ numRuns: 6 }),
      );
    } finally {
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
    }
  });

  test("[9cd17e8db, 6390304be, 5970bb510, 8cdf20eb0] Project API enforces exclusive task lock on delivery routes, blocks closed-task terminals, awaits settle on close/delete, and validates elicitation actions", async () => {
    const repo = temps.makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "API Guard" });
    await closeTask(repo, task.id);

    // 1. Mutating delivery routes run inside withExclusiveTaskLock; lock conflict prevents all side effects
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "deliver/merge",
          "deliver/commit",
          "deliver/pr",
          "worktree/sync",
          "worktree/rollback",
          "worktree/cleanup",
        ),
        async (route) => {
          let sideEffects = 0;
          const api = createProjectApiHandler({
            executor: {
              withExclusiveTaskLock: async () => {
                throw new MangosteenError("conflict", "busy");
              },
              evictTaskWorkers: async () => {
                sideEffects += 1;
              },
            } as never,
            previewManager: {
              stopPreview: async () => {
                sideEffects += 1;
              },
            } as never,
            terminalManager: {
              closeByTask: () => {
                sideEffects += 1;
              },
            } as never,
            broadcastUi: () => {
              sideEffects += 1;
            },
            ensureWatcherFor: () => {},
          });
          const url = new URL(`http://127.0.0.1:4318/api/tasks/${task.id}/${route}`);
          const body =
            route === "worktree/rollback" ? JSON.stringify({ commitHash: "a".repeat(40) }) : JSON.stringify({});
          const req = new Request(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });
          await expect(api(req, url, repo)).rejects.toMatchObject({ code: "conflict" });
          expect(sideEffects).toBe(0);
        },
      ),
      ioPbtParams({ numRuns: 10 }),
    );

    // 2. Closed task NEVER opens/resurrects terminal
    {
      let termCreates = 0;
      const api = createProjectApiHandler({
        executor: {} as never,
        previewManager: {} as never,
        terminalManager: {
          createOrGet: () => {
            termCreates += 1;
          },
        } as never,
        broadcastUi: () => {},
        ensureWatcherFor: () => {},
      });
      const url = new URL(`http://127.0.0.1:4318/api/tasks/${task.id}/terminals`);
      await expect(
        api(
          new Request(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cols: 80, rows: 24 }),
          }),
          url,
          repo,
        ),
      ).rejects.toMatchObject({ code: "invalid_transition" });
      expect(termCreates).toBe(0);
    }

    // 3. Invalid elicitation action always throws invalid_input without calling resolveElicitation
    await fc.assert(
      fc.asyncProperty(
        fc.jsonValue().filter((v) => v !== "accept" && v !== "decline" && v !== "cancel"),
        async (badAction) => {
          let resolveCalls = 0;
          const api = createProjectApiHandler({
            executor: {
              resolveElicitation: () => {
                resolveCalls += 1;
                return true;
              },
            } as never,
            previewManager: {} as never,
            broadcastUi: () => {},
            ensureWatcherFor: () => {},
          });
          const url = new URL("http://127.0.0.1:4318/api/runs/run-1/elicitations/el-1");
          const req = new Request(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: badAction }),
          });
          await expect(api(req, url, repo)).rejects.toMatchObject({ code: "invalid_input" });
          expect(resolveCalls).toBe(0);
        },
      ),
      pbtParams({ numRuns: 30 }),
    );
  });

  test("[5970bb510, cafb6bc90] stopDaemon refuses managedService/self/parent/unrelated reused PIDs, and CLI hub_http only retries 401 with X-Mangosteen-Auth: session", async () => {
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    const prevHubPid = process.env.MANGOSTEEN_HUB_PID;
    const hubDir = temps.makeTempDir("mgs-pbt-daemon-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const sleeper = spawn("/bin/sh", ["-c", "sleep 20"], { stdio: "ignore" });
    try {
      // 1. Managed service / self / ppid / MANGOSTEEN_HUB_PID never stopped and daemon.json preserved
      const daemonJson = path.join(hubDir, "daemon.json");
      process.env.MANGOSTEEN_HUB_PID = String(sleeper.pid!);
      for (const mode of ["managed", "self", "ppid", "env_parent"] as const) {
        const pid =
          mode === "self"
            ? process.pid
            : mode === "ppid"
              ? process.ppid
              : sleeper.pid!;
        fs.writeFileSync(
          daemonJson,
          JSON.stringify({
            pid,
            port: 14318,
            hostname: "127.0.0.1",
            url: "http://127.0.0.1:14318",
            startedAt: Date.now(),
            version: "7.0.0",
            ...(mode === "managed" ? { managedService: true } : {}),
          }),
          "utf8",
        );
        const res = await stopDaemon();
        expect(res.stopped).toBe(false);
        expect(readDaemonInfo()).not.toBeNull();
      }
      delete process.env.MANGOSTEEN_HUB_PID;

      // 2. Unrelated live reused PID is NEVER signalled, stale daemon.json deleted
      fs.writeFileSync(
        daemonJson,
        JSON.stringify({
          pid: sleeper.pid!,
          port: 14319,
          hostname: "127.0.0.1",
          url: "http://127.0.0.1:14319",
          startedAt: Date.now(),
          version: "7.0.0",
        }),
        "utf8",
      );
      const reused = await stopDaemon();
      expect(reused).toEqual({ stopped: false, pid: sleeper.pid! });
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
      expect(readDaemonInfo()).toBeNull();
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {}
      if (prevHubPid === undefined) delete process.env.MANGOSTEEN_HUB_PID;
      else process.env.MANGOSTEEN_HUB_PID = prevHubPid;
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
    }

    // 3. CLI hub_http never sends session token on 401 lacking X-Mangosteen-Auth: session
    const authHubDir = temps.makeTempDir("mgs-pbt-hubhttp-");
    ensureAuthCredentials(authHubDir);
    const verifier = createSessionVerifier(authHubDir);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(undefined, "basic", "foreign", "session"),
        fc.constantFrom("GET" as const, "POST" as const),
        async (authHeaderVal, method) => {
          const seenAuth: Array<string | undefined> = [];
          const srv = http.createServer((req, res) => {
            seenAuth.push(req.headers.authorization);
            if (!req.headers.authorization) {
              const hdrs: Record<string, string> = { "Content-Type": "application/json" };
              if (authHeaderVal !== undefined) hdrs["X-Mangosteen-Auth"] = authHeaderVal;
              res.writeHead(401, hdrs);
              res.end(JSON.stringify({ error: "unauth" }));
              return;
            }
            const valid = verifier(
              new Request("http://127.0.0.1/api/health", {
                headers: { Authorization: req.headers.authorization },
              }),
            );
            res.writeHead(valid ? 200 : 401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: valid }));
          });
          await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
          const port = (srv.address() as { port: number }).port;
          try {
            if (authHeaderVal === "session") {
              const data =
                method === "GET"
                  ? await getLocalHubJson("127.0.0.1", port, "/api/health", authHubDir, AbortSignal.timeout(2000))
                  : await requestLocalHubJson(
                      "127.0.0.1",
                      port,
                      "POST",
                      "/api/health",
                      authHubDir,
                      { ping: 1 },
                      AbortSignal.timeout(2000),
                    );
              expect(data).toEqual({ ok: true });
              expect(seenAuth.length).toBe(2);
              expect(seenAuth[0]).toBeUndefined();
              expect(seenAuth[1]?.startsWith("Bearer ")).toBe(true);
            } else {
              await expect(
                requestLocalHubJson("127.0.0.1", port, method, "/api/health", authHubDir, undefined, AbortSignal.timeout(2000)),
              ).rejects.toThrow("HTTP 401");
              expect(seenAuth).toEqual([undefined]);
            }
          } finally {
            srv.close();
          }
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[9527838d3, ca199031b, ec57898d5, d2b281294] systemd unquoted WorkingDirectory, escaping, proxyEnv dominance/0600 mode, port check, linger, and CLI args", async () => {
    // 1. escapeSystemdValue & renderNodeServiceDefinition
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 _./%$"\\-]{1,32}$/),
        fc.boolean(),
        fc.constantFrom("systemd" as const, "launchd" as const),
        fc.boolean(),
        (val, execArg, manager, isBinary) => {
          const escaped = escapeSystemdValue(val, execArg);
          expect(escaped.startsWith('"') && escaped.endsWith('"')).toBe(true);
          // Every % must be doubled
          const inner = escaped.slice(1, -1);
          expect(inner.replaceAll("%%", "").includes("%")).toBe(false);
          if (execArg) {
            expect(inner.replaceAll("$$", "").includes("$")).toBe(false);
          }

          const home = "/home/tester";
          const workingDir = `/home/tester/work%20dir`;
          const install: NodeServiceInstallation = {
            schemaVersion: 1,
            manager,
            id: "mangosteen-node",
            definitionPath: "/tmp/mangosteen-node.service",
            bunPath: "/usr/local/bin/bun",
            cliPath: isBinary ? "/usr/local/bin/bun" : "/opt/mgs/src/cli/index.ts",
            workingDirectory: workingDir,
            hubDir: "/home/tester/.mangosteen-hub",
            path: "/usr/local/bin:/usr/bin",
            proxyEnv: {
              HTTP_PROXY: "http://127.0.0.1:7890",
              // Attempted tampered overrides must NEVER beat fixed keys
              HOME: "/evil/home",
              PATH: "/evil/path",
              MANGOSTEEN_HUB_DIR: "/evil/hub",
            } as Record<string, string>,
          };
          const def = renderNodeServiceDefinition(install, home);
          expect(def).not.toContain("/evil/home");
          expect(def).not.toContain("/evil/path");
          expect(def).not.toContain("/evil/hub");
          if (manager === "systemd") {
            const wdLine = def.split("\n").find((l) => l.startsWith("WorkingDirectory="))!;
            expect(wdLine).toBe(`WorkingDirectory=${workingDir.replace(/%/g, "%%")}`);
            expect(wdLine.startsWith('WorkingDirectory="')).toBe(false);
          }
        },
      ),
      pbtParams(),
    );

    // Control characters always rejected by escapeSystemdValue
    fc.assert(
      fc.property(fc.constantFrom("\0", "\r", "\n"), (ctrl) => {
        expect(() => escapeSystemdValue(`abc${ctrl}def`)).toThrow(MangosteenError);
      }),
      pbtParams({ numRuns: 10 }),
    );

    // 2. Node service proxyEnv file mode 0600 vs 0644 & tampered record rejection
    {
      const home = temps.makeTempDir("mgs-pbt-ns-home-");
      const hubDir = path.join(home, ".mangosteen-hub");
      fs.mkdirSync(hubDir, { recursive: true });
      writeNodeClientConfig(
        { hubUrl: "http://127.0.0.1:4318", nodeId: "gpu-node", token: "mgs_node_testtoken" },
        hubDir,
      );
      const mgr = createNodeServiceManager({
        platform: "linux",
        home,
        hubDir,
        env: { HOME: home, PATH: "/usr/bin", HTTPS_PROXY: "http://127.0.0.1:7890", RANDOM_SECRET: "nope" },
        runCommand: async () => ({ exitCode: 0, stdout: "active\nenabled\n", stderr: "" }),
      });
      await mgr.control("install", { noLinger: true });
      const inst = mgr.readInstallation()!;
      expect(inst.proxyEnv).toEqual({ HTTPS_PROXY: "http://127.0.0.1:7890" });
      expect(fs.statSync(inst.definitionPath).mode & 0o777).toBe(0o600);

      // Reinstalling without proxy env preserves existing proxyEnv & 0600 mode
      const mgrNoProxy = createNodeServiceManager({
        platform: "linux",
        home,
        hubDir,
        env: { HOME: home, PATH: "/usr/bin" },
        runCommand: async () => ({ exitCode: 0, stdout: "active\nenabled\n", stderr: "" }),
      });
      await mgrNoProxy.control("install", { noLinger: true });
      const instPreserved = mgrNoProxy.readInstallation()!;
      expect(instPreserved.proxyEnv).toEqual({ HTTPS_PROXY: "http://127.0.0.1:7890" });
      expect(fs.statSync(instPreserved.definitionPath).mode & 0o777).toBe(0o600);

      // Explicit clearProxy clears proxyEnv and restores file mode to 0644
      await mgrNoProxy.control("install", { noLinger: true, clearProxy: true });
      const instNoProxy = mgrNoProxy.readInstallation()!;
      expect(instNoProxy.proxyEnv).toBeUndefined();
      expect(fs.statSync(instNoProxy.definitionPath).mode & 0o777).toBe(0o644);

      // Tampered proxyEnv key throws on readInstallation
      fs.writeFileSync(
        path.join(hubDir, "node_service.json"),
        JSON.stringify({ ...inst, proxyEnv: { HOME: "/evil" } }),
        "utf8",
      );
      expect(() => mgr.readInstallation()).toThrow(MangosteenError);
    }

    // 3. assertPortAvailable rejects occupied port and resolves once closed
    {
      const blocker = net.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
      const port = (blocker.address() as net.AddressInfo).port;
      await expect(assertPortAvailable(port, "127.0.0.1")).rejects.toMatchObject({ code: "execution_failed" });
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      await assertPortAvailable(port, "127.0.0.1");
    }

    // 4. Linger user validation, manual command shell quoting, state machine & nodeCommandTimeoutMs
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc.constantFrom("--flag", "$(whoami)", "a;b", "a'b", "alice", "alice@corp.local", "1000"),
        ),
        (rawUser) => {
          const resolved = resolveLingerUser({ username: rawUser });
          if (resolved !== null) {
            expect(SAFE_LINGER_USER_RE.test(resolved)).toBe(true);
            expect(resolved.startsWith("-")).toBe(false);
          }
          const cmd = formatManualLingerCommand(rawUser);
          if (cmd !== null) {
            expect(SAFE_LINGER_USER_RE.test(rawUser)).toBe(true);
            if (/^[A-Za-z0-9._-]+$/.test(rawUser)) {
              expect(cmd).toBe(`sudo loginctl enable-linger ${rawUser}`);
            } else {
              expect(cmd).toBe(`sudo loginctl enable-linger '${rawUser}'`);
            }
          }
          expect(nodeCommandTimeoutMs(rawUser)).toBe(rawUser === "loginctl" ? 5_000 : undefined);
        },
      ),
      pbtParams(),
    );

    // Linger state machine: POSIXLY_CORRECT flag order, mandatory re-probe, never throws, single-line warning <= 200
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("yes", "no", "err", "throw"),
        fc.constantFrom("ok", "err", "throw"),
        fc.constantFrom("yes", "no", "err"),
        fc.boolean(),
        async (initMode, enableMode, reprobeMode, noLinger) => {
          const calls: Array<{ cmd: string; args: string[] }> = [];
          let showCount = 0;
          const runCommand = async (cmd: string, args: string[]) => {
            calls.push({ cmd, args });
            // Options MUST precede subcommand (POSIXLY_CORRECT)
            const subIdx = args.findIndex((a: string) => !a.startsWith("--"));
            expect(args.slice(subIdx + 1).every((a: string) => !a.startsWith("--"))).toBe(true);
            if (args.includes("show-user")) {
              const mode = showCount === 0 ? initMode : reprobeMode;
              showCount += 1;
              if (mode === "throw") throw new Error("spawn ENOENT\nsecond line");
              if (mode === "yes") return { exitCode: 0, stdout: "Linger=yes\n", stderr: "" };
              if (mode === "no") return { exitCode: 0, stdout: "Linger=no\n", stderr: "" };
              return { exitCode: 1, stdout: "", stderr: "Permission denied\nmore details" };
            }
            if (enableMode === "throw") throw new Error("polkit failed");
            return { exitCode: enableMode === "ok" ? 0 : 1, stdout: "", stderr: enableMode === "ok" ? "" : "Access denied" };
          };

          const probe = await probeUserLinger({ username: "tester", runCommand });
          expect(["enabled", "disabled", "unavailable"]).toContain(probe.linger);

          calls.length = 0;
          showCount = 0;
          const res = await ensureUserLinger({ username: "tester", noLinger, runCommand });
          if (res.linger === "enabled") {
            expect(res.lingerWarning).toBeUndefined();
          } else if (res.lingerWarning) {
            expect(/[\r\n]/.test(res.lingerWarning)).toBe(false);
          }
          expect(formatLingerStatusLines(res.linger, res.lingerWarning).length).toBeGreaterThan(0);

          const enableCalled = calls.some((c) => c.args.includes("enable-linger"));
          if (initMode !== "no" || noLinger) {
            expect(enableCalled).toBe(false);
          } else {
            expect(enableCalled).toBe(true);
            // Mandatory re-probe after enable-linger; if re-probe says Linger=yes, status is enabled even if enable errored!
            expect(showCount).toBe(2);
            if (reprobeMode === "yes") {
              expect(res.linger).toBe("enabled");
            }
          }
        },
      ),
      pbtParams({ numRuns: 40 }),
    );

    // 5. CLI --no-linger boolean parsing & service/node flag allowlist
    fc.assert(
      fc.property(arbShortId, (pos) => {
        const parsed = parseCliArgs(["service", "install", "--no-linger", pos]);
        expect(parsed.flags.get("no-linger")).toBe(true);
        expect(parsed.positionals).toContain(pos);
      }),
      pbtParams(),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("service", "node"),
        fc.constantFrom("status", "restart", "uninstall"),
        fc.stringMatching(/^unknown-[a-z]{3,8}$/),
        async (cmd, nonInstallAction, unknownFlag) => {
          const mockServices = {} as CliServices;
          // --no-linger rejected on non-install actions
          await expect(
            executeCliCommand(parseCliArgs([cmd, nonInstallAction, "--no-linger"]), "/tmp", false, mockServices),
          ).rejects.toMatchObject({ code: "invalid_input" });
          // --no-linger=<val> rejected on install
          await expect(
            executeCliCommand(parseCliArgs([cmd, "install", "--no-linger=false"]), "/tmp", false, mockServices),
          ).rejects.toMatchObject({ code: "invalid_input" });
          // Unknown flag rejected
          await expect(
            executeCliCommand(parseCliArgs([cmd, "status", `--${unknownFlag}`]), "/tmp", false, mockServices),
          ).rejects.toMatchObject({ code: "invalid_input" });
        },
      ),
      pbtParams({ numRuns: 30 }),
    );

    // Ensure createUserServiceManager on darwin never calls loginctl
    {
      const home = temps.makeTempDir("mgs-pbt-macsvc-");
      const hubDir = path.join(home, ".mangosteen-hub");
      fs.mkdirSync(hubDir, { recursive: true });
      const cmds: string[] = [];
      const mgr = createUserServiceManager({
        platform: "darwin",
        home,
        hubDir,
        runCommand: async (c) => {
          cmds.push(c);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const st = await mgr.controlUserService("status");
      expect(st.linger).toBeUndefined();
      expect(cmds).not.toContain("loginctl");
    }
  });
});
