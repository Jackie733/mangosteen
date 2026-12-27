import { MangosteenError } from "../../core/errors.ts";
import { createAcpDriver, createCustomAcpDriver } from "./acp_driver.ts";
import { AGY_ACP_PROFILE } from "./acp_profiles.ts";
import { codexAppServerDriver } from "./codex_driver.ts";
import type {
  DriverCapabilities,
  DriverResolveContext,
  DriverSpawn,
  HarnessRunDriver,
} from "./types.ts";

export interface RunDriverPlan {
  driver: HarnessRunDriver;
  spawn: DriverSpawn;
  capabilities: DriverCapabilities;
}

/** 协议原生驱动注册表：Codex App-Server → AGY ACP → 自定义 ACP。 */
export const DEFAULT_RUN_DRIVERS: readonly HarnessRunDriver[] = [
  codexAppServerDriver,
  createAcpDriver(AGY_ACP_PROFILE),
  createCustomAcpDriver(),
];

export class RunDriverRegistry {
  constructor(private readonly drivers: readonly HarnessRunDriver[]) {}

  driverFor(ctx: DriverResolveContext): HarnessRunDriver | undefined {
    return this.drivers.find(driver => driver.canHandle(ctx));
  }

  // Discovery must not build spawn commands or start a process.
  capabilitiesFor(ctx: DriverResolveContext): DriverCapabilities | undefined {
    return this.driverFor(ctx)?.capabilities(ctx);
  }

  resolve(ctx: DriverResolveContext): RunDriverPlan {
    for (const driver of this.drivers) {
      if (driver.canHandle(ctx)) {
        return { driver, spawn: driver.resolveSpawn(ctx), capabilities: driver.capabilities(ctx) };
      }
    }
    throw new MangosteenError("invalid_input", `未找到可处理 ${ctx.target.harness} 的运行驱动`);
  }
}
