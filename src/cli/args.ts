export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
  /** 可重复参数（目前仅 --attach） */
  attachments: string[];
}

/**
 * 前台 `mgs serve` 的默认地址必须保持稳定：浏览器 localStorage 按 origin 隔离，
 * 每次重启都换随机端口会让同一仓库的 Gitee 筛选偏好看起来“丢失”。
 * 仍可通过显式 `--port 0` 申请随机端口。
 */
export const DEFAULT_FOREGROUND_SERVE_PORT = 4318;

export function resolveForegroundServePort(portFlag: string | boolean | undefined): number {
  return typeof portFlag === "string" ? Number(portFlag) : DEFAULT_FOREGROUND_SERVE_PORT;
}

const BOOLEAN_FLAGS: Record<string, true> = {
  json: true,
  diff: true,
  local: true,
  tracked: true,
  all: true,
  general: true,
  help: true,
  "fast-track": true,
  sota: true,
  global: true,
  hub: true,
  single: true,
  "keep-home": true,
  "save-only": true,
  "no-linger": true,
};

export function parseCliArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  const attachments: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const value = token.slice(eq + 1);
        if (key === "attach") attachments.push(value);
        else flags.set(key, value);
      } else if (token === "--attach") {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          attachments.push(next);
          i += 1;
        }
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
  return { command, positionals, flags, attachments };
}
