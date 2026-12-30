import { MangosteenError } from "../core/errors.ts";

export type ServiceManagerKind = "launchd" | "systemd" | "schtasks";

/** Formats a single Windows command-line argument safely for Task Scheduler `<Arguments>`. */
export function quoteWindowsTaskArg(value: string): string {
  const clean = validateServiceText(value);
  if (!/[\s"&|<>^()]/.test(clean) && clean.length > 0) {
    return clean;
  }
  const escaped = clean
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Renders a user-level Windows Task Scheduler 1.2 XML definition (LogonTrigger, LeastPrivilege,
 * Hidden, no UAC, no SCM Session 0) carrying the Mangosteen ownership marker.
 */
export function buildWindowsTaskXml(opts: {
  marker: string;
  description: string;
  command: string;
  arguments: string[];
  workingDirectory: string;
}): string {
  const argsLine = opts.arguments.map(quoteWindowsTaskArg).join(" ");
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    `<!-- ${escapeXml(opts.marker)} -->`,
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${escapeXml(opts.description)}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>3</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(opts.command)}</Command>`,
    `      <Arguments>${escapeXml(argsLine)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(opts.workingDirectory)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

// Managed services do not inherit the installing shell's environment. Persist only the standard
// proxy variables (both casings are used by different agent CLIs) so model traffic can reach the
// network through the user's system proxy.
export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const PROXY_ENDPOINT_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

export function validateServiceText(
  value: string,
  errorMessage = "服务路径和环境值不能包含控制字符或换行符（NUL、CR 或 LF）",
): string {
  if (/[\0\r\n]/.test(value)) {
    throw new MangosteenError("invalid_input", errorMessage);
  }
  return value;
}

export function collectProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const proxyEnv: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value) proxyEnv[key] = validateServiceText(value);
  }
  // Omit when empty so old and new installations serialize identically.
  return Object.keys(proxyEnv).length > 0 ? proxyEnv : undefined;
}

/**
 * Resolves proxy variables for a managed service install/reinstall.
 * Non-interactive shells (e.g. Desktop SSH upgrades) often omit proxy exports from `~/.zshrc`,
 * so reinstalls preserve any previously persisted `proxyEnv` unless the caller explicitly passes
 * `clearProxy` or provides active proxy endpoints in `env`.
 */
export function resolveServiceProxyEnv(
  env: NodeJS.ProcessEnv,
  existingProxyEnv?: Record<string, string>,
  clearProxy?: boolean,
): Record<string, string> | undefined {
  if (clearProxy) return undefined;
  const collected = collectProxyEnv(env);
  if (collected && PROXY_ENDPOINT_KEYS.some((key) => key in collected)) {
    return collected;
  }
  if (existingProxyEnv && Object.keys(existingProxyEnv).length > 0) {
    return { ...existingProxyEnv };
  }
  return collected;
}

export function validateProxyEnvRecord(proxyEnv: unknown, labelPrefix: string): void {
  if (!proxyEnv || typeof proxyEnv !== "object" || Array.isArray(proxyEnv)) {
    throw new MangosteenError("execution_failed", `${labelPrefix}: proxyEnv`);
  }
  for (const [key, value] of Object.entries(proxyEnv)) {
    if (!(PROXY_ENV_KEYS as readonly string[]).includes(key) || typeof value !== "string" || !value) {
      throw new MangosteenError("execution_failed", `${labelPrefix}: proxyEnv.${key}`);
    }
    validateServiceText(value);
  }
}

export function escapeXml(value: string): string {
  return validateServiceText(value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch]!,
  );
}

// ExecStart / Environment values are parsed by systemd, not a shell. Escape both specifiers (%) and variable expansion ($).
export function escapeSystemdValue(value: string, executableArgument = false): string {
  let escaped = validateServiceText(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (executableArgument) escaped = escaped.replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}
