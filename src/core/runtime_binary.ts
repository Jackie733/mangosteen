import * as fs from "node:fs";
import * as path from "node:path";
import { getEmbeddedWebAssets } from "../server/embedded_web_assets.ts";
import { readSourceRevision } from "./revision.ts";

export const HUB_PROTOCOL_VERSION = 1;
export const DEFAULT_GITHUB_REPO = "Jackie733/mangosteen";

export type InstallMode = "binary" | "source";

export interface RuntimeBuildMetadata {
  version: string;
  commit: string;
  buildTime: string;
  installMode: InstallMode;
  protocolVersion: number;
}

let cachedSourceVersion: string | undefined;
let cachedSourceCommit: string | undefined;

function readSourcePackageVersion(): string {
  if (cachedSourceVersion !== undefined) return cachedSourceVersion;
  try {
    const pkgPath = path.resolve(import.meta.dir, "../../package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    cachedSourceVersion = typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.1.0";
  } catch {
    cachedSourceVersion = "1.1.0";
  }
  return cachedSourceVersion;
}

function readCachedSourceCommit(): string {
  if (cachedSourceCommit !== undefined) return cachedSourceCommit;
  cachedSourceCommit = readSourceRevision()?.slice(0, 12) ?? "";
  return cachedSourceCommit;
}

export function isCompiledBinary(): boolean {
  if (getEmbeddedWebAssets() !== null) return true;
  if (process.env.MANGOSTEEN_INSTALL_MODE === "binary") return true;
  if (typeof import.meta.dir === "string" && import.meta.dir.startsWith("/$bunfs")) return true;
  return false;
}

export function getRuntimeBuildMetadata(): RuntimeBuildMetadata {
  const embedded = getEmbeddedWebAssets();
  if (embedded) {
    return {
      version: embedded.version,
      commit: embedded.commit,
      buildTime: embedded.buildTime,
      installMode: "binary",
      protocolVersion: HUB_PROTOCOL_VERSION,
    };
  }
  return {
    version: readSourcePackageVersion(),
    commit: readCachedSourceCommit(),
    buildTime: "",
    installMode: isCompiledBinary() ? "binary" : "source",
    protocolVersion: HUB_PROTOCOL_VERSION,
  };
}

export function buildSelfSpawnArgs(
  subArgs: string[],
  opts?: { execPath?: string; cliPath?: string; binaryMode?: boolean },
): { cmd: string; args: string[] } {
  const cmd = opts?.execPath ?? process.execPath;
  const binaryMode = opts?.binaryMode ?? isCompiledBinary();
  if (binaryMode) {
    return { cmd, args: [...subArgs] };
  }
  const cliPath = opts?.cliPath ?? path.resolve(import.meta.dir, "../cli/index.ts");
  return { cmd, args: ["run", cliPath, ...subArgs] };
}

export function resolveReleaseTargetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin" && arch === "arm64") return "mgs-darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "mgs-darwin-x64";
  if (platform === "linux" && arch === "x64") return "mgs-linux-x64";
  if (platform === "linux" && arch === "arm64") return "mgs-linux-arm64";
  if (platform === "win32" && arch === "x64") return "mgs-windows-x64.exe";
  if (platform === "win32" && arch === "arm64") return "mgs-windows-arm64.exe";
  return null;
}
