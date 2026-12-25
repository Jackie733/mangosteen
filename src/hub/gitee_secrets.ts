import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, canonicalRoot } from "../core/fs.ts";
import type { GiteeApiDeps } from "../core/gitee.ts";
import { resolveHubDir } from "./registry.ts";

export type GiteeTokenSource = "override" | "project" | "env" | "none";

export interface ResolvedProjectGiteeTokenInfo {
  token: string | null;
  source: GiteeTokenSource;
  projectTokenSet: boolean;
  envTokenSet: boolean;
}

const MAX_GITEE_TOKEN_BYTES = 512;

function projectSecretKey(projectRoot: string): string {
  const base = canonicalRoot(projectRoot);
  return createHash("sha256").update(base, "utf8").digest("hex").slice(0, 24);
}

export function giteeSecretsDir(hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "secrets", "gitee");
}

export function projectGiteeTokenPath(projectRoot: string, hubDir: string = resolveHubDir()): string {
  return path.join(giteeSecretsDir(hubDir), `${projectSecretKey(projectRoot)}.token`);
}

export function readProjectGiteeToken(projectRoot: string, hubDir: string = resolveHubDir()): string | null {
  try {
    const filePath = projectGiteeTokenPath(projectRoot, hubDir);
    if (!fs.existsSync(filePath)) return null;
    if (!fs.lstatSync(filePath).isFile()) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function writeProjectGiteeToken(
  projectRoot: string,
  token: string,
  hubDir: string = resolveHubDir(),
): void {
  const clean = typeof token === "string" ? token.trim() : "";
  if (!clean) {
    throw new MangosteenError("invalid_input", "Gitee 企业访问令牌不能为空");
  }
  if (Buffer.byteLength(clean, "utf8") > MAX_GITEE_TOKEN_BYTES || /[\x00-\x1f\x7f]/.test(clean)) {
    throw new MangosteenError("invalid_input", "Gitee 企业访问令牌格式不合法或长度超出限制");
  }
  const dir = giteeSecretsDir(hubDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteFile(projectGiteeTokenPath(projectRoot, hubDir), `${clean}\n`, { mode: 0o600 });
}

export function clearProjectGiteeToken(projectRoot: string, hubDir: string = resolveHubDir()): boolean {
  const filePath = projectGiteeTokenPath(projectRoot, hubDir);
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  return true;
}

export function resolveProjectGiteeTokenInfo(
  projectRoot: string,
  opts?: {
    overrideToken?: string | null;
    hubDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): ResolvedProjectGiteeTokenInfo {
  const envObj = opts?.env ?? process.env;
  const envToken = envObj.GITEE_ENT_MCP_ACCESS_TOKEN?.trim() || null;
  const projectToken = readProjectGiteeToken(projectRoot, opts?.hubDir);

  if (opts?.overrideToken !== undefined) {
    const cleanOverride = opts.overrideToken?.trim() || null;
    return {
      token: cleanOverride,
      source: cleanOverride ? "override" : "none",
      projectTokenSet: Boolean(projectToken),
      envTokenSet: Boolean(envToken),
    };
  }
  if (projectToken) {
    return {
      token: projectToken,
      source: "project",
      projectTokenSet: true,
      envTokenSet: Boolean(envToken),
    };
  }
  if (envToken) {
    return {
      token: envToken,
      source: "env",
      projectTokenSet: false,
      envTokenSet: true,
    };
  }
  return {
    token: null,
    source: "none",
    projectTokenSet: false,
    envTokenSet: false,
  };
}

/**
 * Resolves effective `GiteeApiDeps` for a project, giving explicit test/caller overrides
 * highest priority, then per-project Hub secrets, then `GITEE_ENT_MCP_ACCESS_TOKEN`.
 */
export function resolveProjectGiteeDeps(
  projectRoot: string,
  baseDeps?: GiteeApiDeps,
  opts?: { hubDir?: string; env?: NodeJS.ProcessEnv },
): GiteeApiDeps {
  if (baseDeps?.enterpriseToken !== undefined) {
    return baseDeps;
  }
  const resolved = resolveProjectGiteeTokenInfo(projectRoot, opts);
  return {
    ...(baseDeps ?? {}),
    enterpriseToken: resolved.token,
  };
}
