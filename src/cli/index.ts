#!/usr/bin/env bun
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { getRuntimeBuildMetadata } from "../core/runtime_binary.ts";
import { RUNTIME_CONFLICT_EXIT_CODE } from "../core/runtime_lease.ts";
import { cleanupStaleUpgradeBackup } from "../hub/self_update.ts";
import { parseCliArgs } from "./args.ts";
import { executeCliCommand, type CliServices } from "./commands.ts";
import { helpText, printJson, resolveDefaultRoot } from "./helpers.ts";
import * as userService from "./service.ts";

export { DEFAULT_FOREGROUND_SERVE_PORT, resolveForegroundServePort } from "./args.ts";

export async function runCli(argv: string[], services: CliServices = userService): Promise<number> {
  if (process.platform === "win32") {
    cleanupStaleUpgradeBackup();
  }
  const parsed = parseCliArgs(argv);
  const asJson = parsed.flags.get("json") === true;

  if (parsed.flags.get("version") === true || parsed.command === "version") {
    const meta = getRuntimeBuildMetadata();
    if (asJson) {
      printJson(meta);
    } else {
      process.stdout.write(`${meta.version}\n`);
    }
    return 0;
  }

  if (parsed.flags.get("help") === true || parsed.command === "help") {
    process.stdout.write(`${helpText()}\n`);
    return 0;
  }

  try {
    const rootArg = parsed.flags.get("root");
    const root =
      parsed.command === "service" ||
      parsed.command === "check" ||
      parsed.command === "node" ||
      parsed.command === "nodes" ||
      parsed.command === "desktop-feishu" ||
      parsed.command === "mobile"
        ? process.cwd()
        : typeof rootArg === "string"
          ? canonicalRoot(rootArg)
          : resolveDefaultRoot();

    return await executeCliCommand(parsed, root, asJson, services);
  } catch (error) {
    const errPayload =
      error instanceof MangosteenError
        ? error.toJSON()
        : { code: "execution_failed", message: error instanceof Error ? error.message : String(error) };
    if (asJson) {
      process.stderr.write(`${JSON.stringify({ error: errPayload }, null, 2)}\n`);
    } else {
      process.stderr.write(`错误 [${errPayload.code}]: ${errPayload.message}\n`);
    }
    if (error instanceof MangosteenError && error.code === "runtime_already_running") {
      return RUNTIME_CONFLICT_EXIT_CODE;
    }
    return 1;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
