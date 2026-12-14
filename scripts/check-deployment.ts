#!/usr/bin/env bun
import { runDeploymentCheck } from "../src/cli/check.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(args: string[]): { root?: string; url?: string } {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if ((arg !== "--root" && arg !== "--url") || flags.has(arg)) {
      throw new Error(`Unknown or repeated argument: ${arg}. Usage: bun run deploy:check [--url http://127.0.0.1:4318] [--root <project-absolute-path>]`);
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
    flags.set(arg, value);
  }
  return { root: flags.get("--root"), url: flags.get("--url") };
}

export async function checkDeployment(args: string[]): Promise<boolean> {
  const options = parseArgs(args);
  const result = await runDeploymentCheck(options);
  return result.passed;
}

if (import.meta.main) {
  try {
    if (!(await checkDeployment(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    console.error(`FAIL deployment check: ${message(error)}`);
    process.exitCode = 1;
  }
}
