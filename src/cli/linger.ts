import * as os from "node:os";

export type LingerStatus = "enabled" | "disabled" | "unavailable";

export interface LingerCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type LingerCommandRunner = (
  command: string,
  args: string[],
) => Promise<LingerCommandResult>;

export interface LingerProbeOptions {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  username?: string;
  runCommand: LingerCommandRunner;
}

export interface LingerResult {
  linger: LingerStatus;
  lingerWarning?: string;
  user: string | null;
}

const SAFE_LINGER_USER_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._@-]*\$?|\d+)$/;
const SIMPLE_SHELL_USER_RE = /^[A-Za-z0-9._-]+$/;

function isSafeLingerUser(value: string): boolean {
  if (!value || /[\0\r\n\s]/.test(value)) return false;
  return SAFE_LINGER_USER_RE.test(value);
}

function tryOsUsername(): string | undefined {
  try {
    const name = os.userInfo().username;
    return name || undefined;
  } catch {
    return undefined;
  }
}

function firstErrorLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return "";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

export function resolveLingerUser(options: {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  username?: string;
}): string | null {
  if (options.username !== undefined) {
    const trimmed = options.username.trim();
    return isSafeLingerUser(trimmed) ? trimmed : null;
  }

  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const targetUid = options.uid ?? currentUid;

  // When operating as the current process UID (real CLI & scripts/deploy.ts), always trust
  // the OS account for that UID rather than potentially mismatched USER/LOGNAME env vars.
  if (targetUid !== undefined && targetUid === currentUid) {
    const osUsername = tryOsUsername();
    if (osUsername && isSafeLingerUser(osUsername)) return osUsername;
    const uidText = String(targetUid);
    return isSafeLingerUser(uidText) ? uidText : null;
  }

  const env = options.env ?? process.env;
  const candidates =
    targetUid !== undefined
      ? [env.USER, env.LOGNAME, String(targetUid)]
      : [tryOsUsername(), env.USER, env.LOGNAME];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (isSafeLingerUser(trimmed)) return trimmed;
  }
  return null;
}

export function formatManualLingerCommand(user: string | null): string | null {
  if (!user || !isSafeLingerUser(user)) return null;
  return SIMPLE_SHELL_USER_RE.test(user)
    ? `sudo loginctl enable-linger ${user}`
    : `sudo loginctl enable-linger '${user}'`;
}

function formatDisabledWarning(
  user: string | null,
  opts?: { skipped?: boolean; reason?: string },
): string {
  const cmd = formatManualLingerCommand(user);
  const cmdHint = cmd
    ? `可手动执行：${cmd}`
    : "可手动执行 sudo loginctl enable-linger <user> 开启";
  if (opts?.skipped) {
    return `已通过 --no-linger 跳过自动启用 linger，断开会话或注销后不保活；如需开启${cmdHint}。`;
  }
  if (opts?.reason) {
    return `未能自动启用 linger（${opts.reason}），断开会话或注销后不保活；${cmdHint}。`;
  }
  return `当前未启用 linger，断开会话或注销后不保活；${cmdHint}。`;
}

function formatUnavailableWarning(user: string | null, reason?: string): string {
  const cmd = formatManualLingerCommand(user);
  const reasonPart = reason ? `（${reason}）` : "";
  const cmdPart = cmd ? `；如宿主机支持 systemd-logind，可手动执行：${cmd}` : "";
  return `无法检测或启用 linger${reasonPart}，断开会话或注销后不保活${cmdPart}。`;
}

export async function probeUserLinger(options: LingerProbeOptions): Promise<LingerResult> {
  const user = resolveLingerUser(options);
  if (!user) {
    return {
      linger: "unavailable",
      user: null,
      lingerWarning: formatUnavailableWarning(null, "无法确定当前 Linux 用户名"),
    };
  }

  let res: LingerCommandResult;
  try {
    // Put options before the subcommand so parsing succeeds even under POSIXLY_CORRECT=1.
    res = await options.runCommand("loginctl", ["--property=Linger", "show-user", user]);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const reason = /ENOENT/i.test(msg) ? "未找到 loginctl" : firstErrorLine(msg) || "loginctl 执行失败";
    return {
      linger: "unavailable",
      user,
      lingerWarning: formatUnavailableWarning(user, reason),
    };
  }

  if (res.exitCode === 0) {
    if (/^\s*Linger\s*=\s*yes\s*$/im.test(res.stdout)) {
      return { linger: "enabled", user };
    }
    if (/^\s*Linger\s*=\s*no\s*$/im.test(res.stdout)) {
      return {
        linger: "disabled",
        user,
        lingerWarning: formatDisabledWarning(user),
      };
    }
    return {
      linger: "unavailable",
      user,
      lingerWarning: formatUnavailableWarning(user, "loginctl 未返回有效的 Linger 状态"),
    };
  }

  const combined = `${res.stderr}\n${res.stdout}`;
  if (/not logged in or lingering/i.test(combined)) {
    return {
      linger: "disabled",
      user,
      lingerWarning: formatDisabledWarning(user),
    };
  }

  const detail = firstErrorLine(res.stderr || res.stdout);
  const reason = /ENOENT|command not found/i.test(detail)
    ? "未找到 loginctl"
    : detail || `loginctl 退出码 ${res.exitCode}`;
  return {
    linger: "unavailable",
    user,
    lingerWarning: formatUnavailableWarning(user, reason),
  };
}

export async function ensureUserLinger(
  options: LingerProbeOptions & { noLinger?: boolean },
): Promise<LingerResult> {
  const probed = await probeUserLinger(options);
  if (probed.linger === "enabled") {
    return { linger: "enabled", user: probed.user };
  }

  if (options.noLinger) {
    if (probed.linger === "disabled") {
      return {
        linger: "disabled",
        user: probed.user,
        lingerWarning: formatDisabledWarning(probed.user, { skipped: true }),
      };
    }
    return probed;
  }

  if (probed.linger === "unavailable" || !probed.user) {
    return probed;
  }

  let enableFailureReason: string | null = null;
  try {
    // --no-ask-password prevents polkit/pkttyagent from blocking on /dev/tty.
    const enabled = await options.runCommand("loginctl", ["--no-ask-password", "enable-linger", probed.user]);
    if (enabled.exitCode !== 0) {
      enableFailureReason =
        firstErrorLine(enabled.stderr || enabled.stdout) || `loginctl 退出码 ${enabled.exitCode}`;
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    enableFailureReason = /ENOENT/i.test(msg) ? "未找到 loginctl" : firstErrorLine(msg) || "loginctl 执行失败";
  }

  // Always re-probe after attempting enable-linger: a client timeout or transient error may occur
  // even when systemd-logind already applied the change, or when the post-write state cannot be confirmed.
  const verified = await probeUserLinger(options);
  if (verified.linger === "enabled") {
    return { linger: "enabled", user: verified.user };
  }
  if (enableFailureReason) {
    if (verified.linger === "disabled") {
      return {
        linger: "disabled",
        user: probed.user,
        lingerWarning: formatDisabledWarning(probed.user, { reason: enableFailureReason }),
      };
    }
    return {
      linger: "unavailable",
      user: probed.user,
      lingerWarning: formatUnavailableWarning(probed.user, enableFailureReason),
    };
  }
  return verified;
}

export function formatLingerStatusLines(linger?: LingerStatus, lingerWarning?: string): string[] {
  if (!linger) return [];
  if (linger === "enabled") {
    return ["  会话保活 (linger)：已启用"];
  }
  const label =
    linger === "disabled"
      ? "未启用（断开会话或注销后不保活）"
      : "不可用（断开会话或注销后不保活）";
  return [
    `  会话保活 (linger)：${label}`,
    ...(lingerWarning ? [`  提示：${lingerWarning}`] : []),
  ];
}
