import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeRunId, readTaskState } from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { withProjectWriteLock } from "../core/fs.ts";
import { TASK_ID_RE, TOKEN_ID_RE } from "../core/validate.ts";
import { forbidden, type RemoteAction } from "../hub/remote_actions.ts";
import { readRemoteConfig, type RemoteConfig } from "./remote_config.ts";
import { remoteProjects, type RemoteDependencies } from "./remote_reader.ts";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Result = { status: "pending" | "accepted" | "conflict" | "rejected"; runId?: string };
type Receipt = { owner: string; digest: string; kind: RemoteAction["kind"]; result: string };
const response = (status: number, body: object = {}) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});
function receipt(result: Result) {
  return response(({ accepted: 200, pending: 202, conflict: 409, rejected: 403 })[result.status], result);
}

function parse(url: URL, taskId: string, body: Record<string, unknown>): RemoteAction | null {
  const only = (...names: string[]) => Object.keys(body).every(k => k === "requestId" || k === "taskId" || names.includes(k));
  const { runId, text, revision, content } = body;
  if (url.pathname === "/api/tasks/" + taskId + "/turns" && only("text", "revision") &&
      typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 &&
      typeof text === "string" && text.trim() && !text.trimStart().startsWith("/") &&
      text.length <= 1000 && Buffer.byteLength(text) <= 3000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) {
    return { kind: "turn", revision, text };
  }
  if (typeof runId !== "string" || !TOKEN_ID_RE.test(runId)) return null;
  if (url.pathname === "/api/tasks/" + taskId + "/stop" && only("runId")) return { kind: "stop", runId };
  const id = body.elicitationId;
  if (typeof id !== "string" || !TOKEN_ID_RE.test(id) || url.pathname !== "/api/runs/" + runId + "/elicitations/" + id ||
      !only("runId", "elicitationId", "action", "content") || body.action !== "accept" ||
      !content || typeof content !== "object" || Array.isArray(content)) return null;
  const keys = Object.keys(content).sort();
  if (!keys.length || keys.length > 6) return null;
  const answers: Record<string, string> = {};
  for (const key of keys) {
    const value = (content as Record<string, unknown>)[key];
    if (!TOKEN_ID_RE.test(key) || key in Object.prototype || typeof value !== "string" || !value.trim() || value.length > 500) return null;
    answers[key] = value;
  }
  return { kind: "answer", runId, elicitationId: id, content: answers };
}

// Keep tombstones separate from expiring audit data. Removing an audit entry must
// never make an old request eligible for dispatch again, even after a restart.
function openLedger(dir: string) {
  const file = path.join(dir, "remote-requests.sqlite");
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) forbidden();
  } finally {
    fs.closeSync(fd);
  }
  const db = new Database(file);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, owner TEXT, digest TEXT, kind TEXT, result TEXT);
    CREATE TABLE IF NOT EXISTS audit(at INTEGER, actor TEXT, project TEXT, kind TEXT, id TEXT, status TEXT);
    CREATE INDEX IF NOT EXISTS audit_time ON audit(at);`);
  return db;
}

export async function remoteRequest(req: Request, url: URL, config: RemoteConfig, deps: RemoteDependencies,
  dir: string, session: string, valid: () => boolean, now: () => number) {
  if (config.mode !== "controlled") return response(403);
  const project = url.searchParams.get("project");
  const grant = config.grants?.find(g => g.project === project);
  if (!grant) return response(403);
  const root = config.roots[config.projects.indexOf(grant.project)]!;
  const lookup = req.method === "GET";
  if (lookup ? !url.pathname.startsWith("/api/remote/requests/") :
    req.method !== "POST" || req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return response(403);
  if ([...url.searchParams.keys()].some(k => k !== "project" && !(lookup && k === "task")) ||
      url.searchParams.size !== (lookup ? 2 : 1)) return response(403);
  const body = lookup ? null : await req.json().catch(() => null) as Record<string, unknown> | null;
  const task = lookup ? url.searchParams.get("task") : body?.taskId;
  const id = lookup ? url.pathname.slice("/api/remote/requests/".length) : body?.requestId;
  if (typeof task !== "string" || !TASK_ID_RE.test(task) || typeof id !== "string" || !uuid.test(id)) return response(403);
  const command = body ? parse(url, task, body) : null;
  if (!lookup && !command) return response(403);
  const owner = hash(JSON.stringify([project, root, task]));
  const digest = hash(JSON.stringify(command));
  const authorize = () => {
    if (!valid() || JSON.stringify(readRemoteConfig(dir)) !== JSON.stringify(config) ||
        !remoteProjects(config).some(p => p.root === root && p.id === project) || (command && !grant[command.kind])) forbidden();
    return grant;
  };
  if (!valid()) return response(401);
  authorize();
  const db = openLedger(dir);
  try {
    const read = () => db.query<Receipt, [string]>("SELECT * FROM requests WHERE id=?").get(id);
    const previous = (row: Receipt) => {
      const result: Result = JSON.parse(row.result);
      if (row.kind === "turn" && result.status === "pending" && result.runId) {
        // A process can die after starting the worker but before committing the receipt.
        // Only positive execution evidence resolves this window. Never infer a rejection.
        const run = readTaskState(root, task).runs.find(r => r.id === result.runId);
        if (run && (run.childPid || run.status === "succeeded")) return receipt({ status: "accepted", runId: run.id });
      }
      return receipt(result);
    };
    if (lookup) {
      const row = read();
      if (!row || row.owner !== owner || !grant[row.kind]) return response(404);
      return previous(row);
    }
    if (!command) return response(403);
    const runId = command.kind === "turn" ? makeRunId() : command.runId;
    const audit = (status: string) => db.run("INSERT INTO audit VALUES (?,?,?,?,?,?)",
      [now(), session.slice(0, 16), project, command.kind, id, status]);
    // Commit the reservation under the project lock, then release before calling
    // the executor, whose own task mutations acquire the same non-reentrant lock.
    const existing = await withProjectWriteLock(root, () => db.transaction(() => {
      authorize();
      db.run("DELETE FROM audit WHERE at < ?", [now() - 7 * 86400_000]);
      const row = read();
      if (row) return row.owner === owner && row.digest === digest ? previous(row) : response(409);
      const count = db.query<{ n: number }, [number, string, string]>(
        "SELECT count(*) n FROM audit WHERE at >= ? AND project=? AND kind=? AND status='pending'",
      ).get(now() - 60_000, grant.project, command.kind);
      if ((count?.n ?? 0) >= (command.kind === "turn" ? 3 : 20)) return response(429);
      db.run("INSERT INTO requests VALUES (?,?,?,?,?)", [id, owner, digest, command.kind, JSON.stringify({ status: "pending", runId })]);
      audit("pending");
      return null;
    }).immediate());
    if (existing) return existing;
    let result: Result;
    try {
      await deps.executor.executeRemoteAction(root, task, command, authorize, runId);
      result = { status: "accepted", runId };
    } catch (e) {
      if (!(e instanceof MangosteenError)) return receipt({ status: "pending" });
      if (["revision_conflict", "already_running", "conflict", "invalid_transition", "not_found"].includes(e.code)) result = { status: "conflict" };
      else if (e.code === "forbidden") result = { status: "rejected" };
      else return receipt({ status: "pending" });
    }
    await withProjectWriteLock(root, () => db.transaction(() => {
      db.run("UPDATE requests SET result=? WHERE id=?", [JSON.stringify(result), id]);
      audit(result.status);
    }).immediate());
    if (!valid()) return response(401);
    return receipt(result);
  } finally {
    db.close();
  }
}
