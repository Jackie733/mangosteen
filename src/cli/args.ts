export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

/**
 * 前台 `mgs serve` 默认使用固定端口 4318（仍可通过 `--port 0` 申请随机端口）。
 */
export const DEFAULT_FOREGROUND_SERVE_PORT = 4318;

export function resolveForegroundServePort(portFlag: string | boolean | undefined): number {
  return typeof portFlag === "string" ? Number(portFlag) : DEFAULT_FOREGROUND_SERVE_PORT;
}

const BOOLEAN_FLAGS: Record<string, true> = {
  json: true,
  general: true,
  help: true,
  hub: true,
  single: true,
  "keep-home": true,
  "save-only": true,
  "no-linger": true,
  "allow-insecure-lan": true,
  "read-only": true,
  "allow-deliver": true,
  encrypt: true,
};

export function parseCliArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        const cmd = positionals[0];
        const isBoolean =
          key === "hub" && cmd === "nodes" ? false : Object.hasOwn(BOOLEAN_FLAGS, key);
        if (!isBoolean && next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else if (token === "-h") {
      flags.set("help", true);
    } else {
      positionals.push(token);
    }
  }

  const command = positionals.shift() ?? "help";
  return { command, positionals, flags };
}
