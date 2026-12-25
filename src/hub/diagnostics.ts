import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import packageInfo from "../../package.json";
import { generalWorkspaceRoot, listTasks, readTaskState } from "../core/engine.ts";
import { atomicWriteFile, canonicalRoot, isProcessAlive } from "../core/fs.ts";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../core/types.ts";
import { discoverHarnesses } from "./discovery.ts";
import {
  daemonInfoPath,
  hubConfigPath,
  hubLogPath,
  readDaemonInfo,
  readHubConfig,
  resolveHubDir,
} from "./registry.ts";
import type { DaemonInfo, HarnessInfo } from "./types.ts";

export const MAX_DIAGNOSTICS_BUNDLE_BYTES = 4 * 1024 * 1024;
const DEFAULT_HUB_LOG_TAIL_LINES = 2000;
const DEFAULT_HUB_LOG_MAX_BYTES = 512 * 1024;
const MAX_FAILED_RUN_SAMPLES = 10;
const MAX_RUN_LOG_TAIL_BYTES = 32 * 1024;
const MAX_RUN_TRACE_TAIL_LINES = 40;

export interface ScrubSecretsOptions {
  keepHome?: boolean;
  homeDir?: string;
}

/**
 * Redact credentials, tokens, passwords, webhook URLs, auth hashes, and home directory paths
 * before exporting diagnostics.
 */
export function scrubSecrets(text: string, options: ScrubSecretsOptions = {}): string {
  if (!text) return text;
  let out = text;

  // 1. Authorization / Bearer tokens
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");

  // 2. JWT tokens (three base64url segments starting with eyJ)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]");

  // 3. Common API keys (OpenAI, Anthropic, GitHub, GitLab, Slack, Google, AWS)
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[REDACTED_GH_TOKEN]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GH_TOKEN]");
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_GL_TOKEN]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, "[REDACTED_SLACK_TOKEN]");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_GOOGLE_KEY]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]");

  // 4. URLs with embedded user:pass@ credentials
  out = out.replace(/(https?:\/\/)([^:@\s/"']+):([^@\s/"']+)@/gi, "$1[REDACTED]:[REDACTED]@");

  // 5. Webhook / query string secret parameters
  out = out.replace(
    /([?&](?:token|access_token|secret|key|api_key|apikey|password|webhook_token|sig|signature)=)([^&\s"'`]+)/gi,
    "$1[REDACTED]",
  );

  // 6. Webhook URLs with path tokens (Slack/Discord/Feishu/DingTalk/WeCom)
  out = out.replace(
    /(https?:\/\/[^\s"'`]*(?:hooks\.slack\.com|discord\.com\/api\/webhooks|open\.feishu\.cn\/open-apis\/bot\/v2\/hook|oapi\.dingtalk\.com\/robot\/send|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send)[^\s"'`]*)/gi,
    "[REDACTED_WEBHOOK_URL]",
  );

  // 7. JSON secret fields (including auth.json passwordHash/salt/secret/token/webhookUrl)
  out = out.replace(
    /("(?:api[_-]?key|token|secret|password|passwordHash|salt|webhookUrl|accessToken|refreshToken|privateKey|authorization|cookie|sessionToken)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"',
  );

  // 8. KEY=VALUE env assignments
  out = out.replace(
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE)[A-Z0-9_]*)=([^\s"'`]+)/g,
    "$1=[REDACTED]",
  );

  // 9. Replace $HOME path unless --keep-home was requested
  if (!options.keepHome) {
    const homeDir = (options.homeDir ?? os.homedir()).replace(/[\\/]+$/, "");
    if (homeDir.length > 1) {
      const escaped = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(escaped, "g"), "~");
      const fwd = homeDir.replace(/\\/g, "/");
      if (fwd !== homeDir) {
        const escapedFwd = fwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(escapedFwd, "g"), "~");
      }
    }
  }

  return out;
}

export const isPidAlive = isProcessAlive;

/**
 * Append a structured JSON event line to ~/.mangosteen-hub/hub.log.
 */
export function appendHubLifecycleEvent(event: string, payload: Record<string, unknown> = {}): void {
  try {
    const dir = resolveHubDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify({ ts: new Date().toISOString(), event, ...payload })}\n`;
    fs.appendFileSync(hubLogPath(), line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Non-fatal: logging must never block Hub startup or shutdown.
  }
}

/**
 * Read only the tail of a potentially huge file without loading the entire file into memory.
 */
export function readTailLines(
  filePath: string,
  maxLines = DEFAULT_HUB_LOG_TAIL_LINES,
  maxBytes = DEFAULT_HUB_LOG_MAX_BYTES,
): { text: string; totalBytes: number; truncated: boolean } {
  if (!fs.existsSync(filePath)) {
    return { text: "", totalBytes: 0, truncated: false };
  }
  const st = fs.statSync(filePath);
  const totalBytes = st.size;
  if (totalBytes === 0) {
    return { text: "", totalBytes: 0, truncated: false };
  }
  const readSize = Math.min(totalBytes, maxBytes);
  const offset = totalBytes - readSize;
  const buf = Buffer.allocUnsafe(readSize);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buf, 0, readSize, offset);
  } finally {
    fs.closeSync(fd);
  }
  let raw = buf.toString("utf8");
  let truncated = offset > 0;
  if (offset > 0) {
    // Drop the possibly partial first line when reading mid-file
    const nl = raw.indexOf("\n");
    if (nl >= 0) raw = raw.slice(nl + 1);
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length > maxLines) {
    truncated = true;
    raw = lines.slice(-maxLines).join("\n");
  }
  return { text: raw, totalBytes, truncated };
}

function readGitVersion(): string | null {
  try {
    return execFileSync("git", ["--version"], { encoding: "utf8", timeout: 3000 }).trim();
  } catch {
    return null;
  }
}

export interface DiagnosticRunSample {
  projectId: string;
  projectName: string;
  taskId: string;
  runId: string;
  action: string;
  harness: string;
  model: string;
  status: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  handoffMode?: string;
  peakContextTokens?: number;
  contextWindow?: number;
  errorSummary?: string;
  logTail?: string;
  traceTail?: string[];
}

export interface DiagnosticsBundle {
  schemaVersion: 1;
  generatedAt: string;
  truncated: boolean;
  meta: {
    mangosteenVersion: string;
    bunVersion: string;
    platform: string;
    arch: string;
    gitVersion: string | null;
    days: number;
    taskFilter?: string;
    keepHome: boolean;
  };
  daemon: {
    present: boolean;
    alive: boolean;
    info: DaemonInfo | null;
  };
  hub: {
    hubDir: string;
    configExists: boolean;
    authConfigured: boolean;
    projectCount: number;
    outputLanguage: string;
    notificationsEnabled: boolean;
    webhookConfigured: boolean;
    projects: Array<{
      id: string;
      name: string;
      root: string;
      exists: boolean;
      openTaskCount: number;
      legacyConfigFields?: string[];
    }>;
  };
  harnesses: Array<{
    id: string;
    label: string;
    installed: boolean;
    executable?: string;
    version?: string;
    defaultModel?: string;
    modelCount: number;
  }>;
  uncleanShutdownCount: number;
  hubLog: {
    totalBytes: number;
    truncated: boolean;
    tail: string;
  };
  failedRuns: DiagnosticRunSample[];
}

export interface CollectDiagnosticsOptions {
  root?: string;
  days?: number;
  taskId?: string;
  keepHome?: boolean;
  homeDir?: string;
  maxBytes?: number;
  harnesses?: HarnessInfo[];
}

export async function collectDiagnostics(
  options: CollectDiagnosticsOptions = {},
): Promise<DiagnosticsBundle> {
  const days =
    typeof options.days === "number" && Number.isFinite(options.days) && options.days > 0
      ? Math.min(90, Math.floor(options.days))
      : 7;
  const keepHome = Boolean(options.keepHome);
  const scrubOpts: ScrubSecretsOptions = {
    keepHome,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  };
  const scrub = (s: string) => scrubSecrets(s, scrubOpts);

  const hubDir = resolveHubDir();
  const configExists = fs.existsSync(hubConfigPath());
  const authConfigured = fs.existsSync(path.join(hubDir, "auth.json"));
  const hubConfig = readHubConfig();
  const daemonInfo = fs.existsSync(daemonInfoPath()) ? readDaemonInfo() : null;
  const daemonAlive = daemonInfo ? isPidAlive(daemonInfo.pid) : false;

  const projectRoots = new Map<string, { id: string; name: string; root: string }>();
  for (const p of hubConfig.projects) {
    projectRoots.set(p.root, { id: p.id, name: p.name, root: p.root });
  }
  const generalDir = generalWorkspaceRoot();
  if (fs.existsSync(generalDir)) {
    try {
      const generalCanon = canonicalRoot(generalDir);
      if (!projectRoots.has(generalCanon)) {
        projectRoots.set(generalCanon, {
          id: GENERAL_WORKSPACE_ID,
          name: GENERAL_WORKSPACE_NAME,
          root: generalCanon,
        });
      }
    } catch {
      // Ignore unreadable general workspace root during offline diagnostics.
    }
  }
  if (options.root) {
    try {
      const canon = canonicalRoot(options.root);
      if (!projectRoots.has(canon)) {
        projectRoots.set(canon, {
          id: "cli-root",
          name: path.basename(canon),
          root: canon,
        });
      }
    } catch {
      // Ignore nonexistent --root when collecting offline diagnostics
    }
  }

  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const projectsSummary: DiagnosticsBundle["hub"]["projects"] = [];
  const candidateRuns: Array<{
    startedAt: number;
    sample: DiagnosticRunSample;
    projectRoot: string;
  }> = [];

  for (const proj of projectRoots.values()) {
    const exists = fs.existsSync(proj.root);
    let openTaskCount = 0;
    const legacyConfigFields: string[] = [];
    if (exists) {
      try {
        const rawProjectJsonPath = path.join(proj.root, ".mangosteen", "project.json");
        if (fs.existsSync(rawProjectJsonPath)) {
          const rawObj = JSON.parse(fs.readFileSync(rawProjectJsonPath, "utf8")) as Record<string, unknown>;
          if (rawObj && typeof rawObj === "object") {
            if ("routing" in rawObj && rawObj.routing !== undefined) {
              legacyConfigFields.push("routing");
            }
            if ("automation" in rawObj && rawObj.automation !== undefined) {
              legacyConfigFields.push("automation");
              const rawAuto = rawObj.automation;
              if (rawAuto && typeof rawAuto === "object" && "autoReview" in rawAuto) {
                legacyConfigFields.push("automation.autoReview");
              }
            }
            const rawChecks = rawObj.checks;
            if (
              rawChecks &&
              typeof rawChecks === "object" &&
              Array.isArray((rawChecks as { commands?: unknown }).commands) &&
              (rawChecks as { commands: Array<Record<string, unknown>> }).commands.some(
                (c) => c && typeof c === "object" && "runOnAutoCheck" in c,
              )
            ) {
              legacyConfigFields.push("checks.commands.runOnAutoCheck");
            }
          }
        }
      } catch {
        // Ignore unreadable project.json while collecting offline diagnostics
      }
      try {
        const summaries = listTasks(proj.root, { scope: "all" });
        openTaskCount = summaries.filter((t) => t.status === "open").length;
        for (const summary of summaries) {
          if (options.taskId && summary.id !== options.taskId) continue;
          if (!options.taskId && summary.updatedAt < cutoffMs) continue;
          try {
            const state = readTaskState(proj.root, summary.id);
            for (const run of state.runs) {
              const include =
                Boolean(options.taskId) ||
                run.status === "failed" ||
                run.status === "cancelled" ||
                (run.exitCode !== null && run.exitCode !== 0);
              if (!include) continue;
              if (!options.taskId && run.startedAt < cutoffMs) continue;
              candidateRuns.push({
                startedAt: run.startedAt,
                projectRoot: proj.root,
                sample: {
                  projectId: proj.id,
                  projectName: scrub(proj.name),
                  taskId: state.id,
                  runId: run.id,
                  action: run.action,
                  harness: run.harness,
                  model: run.effectiveModel || run.model,
                  status: run.status,
                  exitCode: run.exitCode,
                  startedAt: run.startedAt,
                  endedAt: run.endedAt,
                  ...(run.handoffMode ? { handoffMode: run.handoffMode } : {}),
                  ...(run.peakContextTokens !== undefined ? { peakContextTokens: run.peakContextTokens } : {}),
                  ...(run.contextWindow !== undefined ? { contextWindow: run.contextWindow } : {}),
                  ...(run.errorSummary ? { errorSummary: scrub(run.errorSummary) } : {}),
                },
              });
            }
          } catch {
            // Skip unreadable task state during offline diagnosis
          }
        }
      } catch {
        // Project not initialized or unreadable
      }
    }
    projectsSummary.push({
      id: proj.id,
      name: scrub(proj.name),
      root: scrub(proj.root),
      exists,
      openTaskCount,
      ...(legacyConfigFields.length > 0 ? { legacyConfigFields } : {}),
    });
  }

  candidateRuns.sort((a, b) => b.startedAt - a.startedAt);
  const selectedRuns = candidateRuns.slice(0, MAX_FAILED_RUN_SAMPLES);
  const failedRuns: DiagnosticRunSample[] = selectedRuns.map(({ sample, projectRoot }) => {
    const runsDir = path.join(projectRoot, ".mangosteen", "tasks", sample.taskId, "runs");
    const logFile = path.join(runsDir, `${sample.runId}.log`);
    const traceFile = path.join(runsDir, `${sample.runId}.events.jsonl`);
    const logTailRaw = readTailLines(logFile, 200, MAX_RUN_LOG_TAIL_BYTES).text;
    const traceTailRaw = readTailLines(traceFile, MAX_RUN_TRACE_TAIL_LINES, MAX_RUN_LOG_TAIL_BYTES).text;
    return {
      ...sample,
      ...(logTailRaw ? { logTail: scrub(logTailRaw) } : {}),
      ...(traceTailRaw
        ? {
            traceTail: traceTailRaw
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => scrub(line)),
          }
        : {}),
    };
  });

  const hubLogRead = readTailLines(hubLogPath(), DEFAULT_HUB_LOG_TAIL_LINES, DEFAULT_HUB_LOG_MAX_BYTES);
  const scrubbedHubLog = scrub(hubLogRead.text);
  const uncleanShutdownCount = (scrubbedHubLog.match(/"event"\s*:\s*"unclean_shutdown"/g) ?? []).length;

  let harnesses: HarnessInfo[] = [];
  if (options.harnesses) {
    harnesses = options.harnesses;
  } else {
    try {
      harnesses = await discoverHarnesses();
    } catch {
      harnesses = [];
    }
  }

  const bundle: DiagnosticsBundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    truncated: hubLogRead.truncated,
    meta: {
      mangosteenVersion: packageInfo.version,
      bunVersion: typeof Bun !== "undefined" ? Bun.version : process.version,
      platform: process.platform,
      arch: process.arch,
      gitVersion: readGitVersion(),
      days,
      ...(options.taskId ? { taskFilter: options.taskId } : {}),
      keepHome,
    },
    daemon: {
      present: daemonInfo !== null,
      alive: daemonAlive,
      info: daemonInfo
        ? {
            ...daemonInfo,
            url: scrub(daemonInfo.url),
          }
        : null,
    },
    hub: {
      hubDir: scrub(hubDir),
      configExists,
      authConfigured,
      projectCount: projectsSummary.length,
      outputLanguage: hubConfig.outputLanguage ?? "auto",
      notificationsEnabled: Boolean(hubConfig.notifications?.webhookEnabled),
      webhookConfigured: Boolean(hubConfig.notifications?.webhookUrl),
      projects: projectsSummary,
    },
    harnesses: harnesses.map((h) => ({
      id: h.id,
      label: h.label,
      installed: h.installed,
      ...(h.executable ? { executable: scrub(h.executable) } : {}),
      ...(h.defaultModel ? { defaultModel: h.defaultModel } : {}),
      modelCount: h.models.length,
    })),
    uncleanShutdownCount,
    hubLog: {
      totalBytes: hubLogRead.totalBytes,
      truncated: hubLogRead.truncated,
      tail: scrubbedHubLog,
    },
    failedRuns,
  };

  return enforceBundleSizeBudget(bundle, options.maxBytes ?? MAX_DIAGNOSTICS_BUNDLE_BYTES);
}

function enforceBundleSizeBudget(bundle: DiagnosticsBundle, maxBytes: number): DiagnosticsBundle {
  const byteSize = () => Buffer.byteLength(JSON.stringify(bundle, null, 2), "utf8");
  let currentBytes = byteSize();
  if (currentBytes <= maxBytes) return bundle;

  bundle.truncated = true;

  // 1. Drop per-run traceTail and clamp logTail from oldest runs first
  for (let i = bundle.failedRuns.length - 1; i >= 0 && currentBytes > maxBytes; i--) {
    const run = bundle.failedRuns[i]!;
    if (run.traceTail) {
      delete run.traceTail;
      currentBytes = byteSize();
      if (currentBytes <= maxBytes) return bundle;
    }
    if (run.logTail && run.logTail.length > 2048) {
      run.logTail = run.logTail.slice(-2048);
      currentBytes = byteSize();
      if (currentBytes <= maxBytes) return bundle;
    }
  }

  // 2. Trim hubLog.tail in a single step based on excess bytes
  if (currentBytes > maxBytes && bundle.hubLog.tail.length > 0) {
    bundle.hubLog.truncated = true;
    const excess = currentBytes - maxBytes;
    const keepChars = Math.max(0, bundle.hubLog.tail.length - excess - 256);
    bundle.hubLog.tail = keepChars > 0 ? bundle.hubLog.tail.slice(-keepChars) : "";
    currentBytes = byteSize();
  }

  // 3. Final safety trim if maxBytes is very small
  if (currentBytes > maxBytes && bundle.failedRuns.length > 0) {
    while (bundle.failedRuns.length > 0 && byteSize() > maxBytes) {
      bundle.failedRuns.pop();
    }
  }
  if (bundle.hubLog.tail.length > 0 && byteSize() > maxBytes) {
    bundle.hubLog.truncated = true;
    bundle.hubLog.tail = "";
  }

  return bundle;
}

export async function writeDiagnosticsBundle(
  options: CollectDiagnosticsOptions & { outPath?: string } = {},
): Promise<{ path: string; bytes: number; bundle: DiagnosticsBundle }> {
  const bundle = await collectDiagnostics(options);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const targetPath = path.resolve(
    options.outPath?.trim() || path.join(process.cwd(), `mangosteen-diagnose-${stamp}.json`),
  );
  const serialized = `${JSON.stringify(bundle, null, 2)}\n`;
  if (targetPath.endsWith(".gz")) {
    const gz = Bun.gzipSync(Buffer.from(serialized, "utf8"));
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, gz);
    return { path: targetPath, bytes: gz.byteLength, bundle };
  }
  atomicWriteFile(targetPath, serialized);
  return { path: targetPath, bytes: Buffer.byteLength(serialized, "utf8"), bundle };
}
