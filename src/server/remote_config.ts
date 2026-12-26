import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { isIPv4 } from "node:net";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson, readJsonStrict } from "../core/fs.ts";
import { encodeScryptSecret } from "../core/scrypt.ts";
import { GENERAL_WORKSPACE_ID } from "../core/types.ts";

export interface RemoteConfig {
  schemaVersion: 2;
  mode: "read-only";
  bind: string;
  peer: string;
  port: number;
  origin: string;
  projects: string[];
  roots: string[];
  passwordHash: string;
  generation: string;
}

function privateIPv4(input: string) {
  return typeof input === "string" && isIPv4(input) &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.0\.0\.1$)/.test(input);
}

function validate(cfg: RemoteConfig) {
  if (!cfg || cfg.schemaVersion !== 2 || cfg.mode !== "read-only" ||
      !privateIPv4(cfg.bind) || !privateIPv4(cfg.peer) ||
      !Number.isInteger(cfg.port) || cfg.port < 1024 || cfg.port > 65535 ||
      typeof cfg.origin !== "string" || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(cfg.origin) ||
      !Array.isArray(cfg.projects) || !cfg.projects.length || cfg.projects.length > 64 ||
      cfg.projects.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || id === GENERAL_WORKSPACE_ID) ||
      !Array.isArray(cfg.roots) || cfg.roots.length !== cfg.projects.length ||
      cfg.roots.some(root => typeof root !== "string" || !path.isAbsolute(root)) ||
      new Set(cfg.roots).size !== cfg.roots.length ||
      new Set(cfg.projects).size !== cfg.projects.length ||
      typeof cfg.passwordHash !== "string" || !/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(cfg.passwordHash) ||
      typeof cfg.generation !== "string" || !/^[a-f0-9]{32}$/.test(cfg.generation)) {
    throw new MangosteenError("invalid_input", "远程配置无效，请检查地址、端口、HTTPS Origin 和项目 ID");
  }
  if (!URL.canParse(cfg.origin) || new URL(cfg.origin).origin !== cfg.origin) {
    throw new MangosteenError("invalid_input", "需要规范化的 HTTPS Origin，不含路径或末尾斜杠");
  }
  return cfg;
}

export function remoteConfigPath(dir: string) {
  return path.join(dir, "remote.json");
}

export function readRemoteConfig(dir: string): RemoteConfig | null {
  const file = remoteConfigPath(dir);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new MangosteenError("invalid_input", "remote.json 必须是权限为 0600 的普通文件");
  }
  return validate(readJsonStrict<RemoteConfig>(file, 16 * 1024));
}

type Settings = Pick<RemoteConfig, "bind" | "peer" | "port" | "origin" | "projects" | "roots">;

export function setRemotePassword(dir: string, settings?: Settings): string {
  const previous = settings ?? readRemoteConfig(dir);
  if (!previous) throw new MangosteenError("invalid_input", "尚未启用远程入口");
  const password = randomBytes(32).toString("base64url");
  const cfg = validate({
    ...previous, schemaVersion: 2, mode: "read-only",
    passwordHash: encodeScryptSecret(password), generation: randomBytes(16).toString("hex"),
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (Buffer.byteLength(JSON.stringify(cfg, null, 2)) >= 16 * 1024) {
    throw new MangosteenError("invalid_input", "远程项目配置过大");
  }
  atomicWriteJson(remoteConfigPath(dir), cfg, 0o600);
  return password;
}

export function revokeRemoteSessions(dir: string) {
  const cfg = readRemoteConfig(dir);
  if (!cfg) throw new MangosteenError("invalid_input", "尚未启用远程入口");
  atomicWriteJson(remoteConfigPath(dir), { ...cfg, generation: randomBytes(16).toString("hex") }, 0o600);
}

export function disableRemote(dir: string) {
  fs.rmSync(remoteConfigPath(dir), { force: true });
}
