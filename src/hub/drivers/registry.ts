import { MangosteenError } from "../../core/errors.ts";
import { createAcpDriver, createCustomAcpDriver } from "./acp_driver.ts";
import { AGY_ACP_PROFILE, OPENCODE_ACP_PROFILE, QODERCN_ACP_PROFILE } from "./acp_profiles.ts";
import { codexAppServerDriver } from "./codex_driver.ts";
import { rpcEligible } from "./eligibility.ts";
import { headlessCliDriver } from "./headless_driver.ts";
import type {
  DriverCapabilities,
  DriverResolveContext,
  DriverSpawn,
  HarnessRunDriver,
} from "./types.ts";

export { rpcEligible };

export interface RunDriverPlan {
  driver: HarnessRunDriver;
  spawn: DriverSpawn;
  capabilities: DriverCapabilities;
}

/** 固定解析顺序：Codex 私有协议 → 通用 ACP（opencode / qodercn / agy / custom acp）→ 命令行兜底（仅非纯协议 CLI）。 */
export const DEFAULT_RUN_DRIVERS: readonly HarnessRunDriver[] = [
  codexAppServerDriver,
  createAcpDriver(OPENCODE_ACP_PROFILE),
  createAcpDriver(QODERCN_ACP_PROFILE),
  createAcpDriver(AGY_ACP_PROFILE),
  createCustomAcpDriver(),
  headlessCliDriver,
];

export class RunDriverRegistry {
  constructor(private readonly drivers: readonly HarnessRunDriver[]) {}

  resolve(ctx: DriverResolveContext): RunDriverPlan {
    for (const driver of this.drivers) {
      if (driver.canHandle(ctx)) {
        return { driver, spawn: driver.resolveSpawn(ctx), capabilities: driver.capabilities(ctx) };
      }
    }
    throw new MangosteenError("invalid_input", `未找到可处理 ${ctx.target.harness} 的运行驱动`);
  }
}
