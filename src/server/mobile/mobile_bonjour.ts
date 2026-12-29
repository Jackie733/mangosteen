import { spawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import { sha256 } from "../../core/noise_e2ee.ts";

export interface MobileBonjourHandle {
  stop(): void;
}

/**
 * Best-effort zero-dependency LAN Bonjour (`_mangosteen._tcp`) publisher.
 * Publishes ONLY non-sensitive discovery metadata (`v=1`, `rid8=<hash prefix>`).
 * Uses `dns-sd` on macOS and `avahi-publish-service` on Linux when present; silently
 * no-ops in headless/container/WSL environments without mDNS daemons.
 */
export function startMobileBonjourPublisher(opts: {
  runtimeId: string;
  port: number;
  enabled: boolean;
}): MobileBonjourHandle {
  if (!opts.enabled || !Number.isInteger(opts.port) || opts.port <= 0) {
    return { stop() {} };
  }

  const ridHash8 = sha256(Buffer.from(opts.runtimeId, "utf8")).subarray(0, 4).toString("hex");
  const serviceName = `Mangosteen-${(os.hostname() || "host").replace(/[^A-Za-z0-9-]/g, "").slice(0, 24)}-${ridHash8.slice(0, 4)}`;

  let child: ChildProcess | null = null;
  try {
    if (process.platform === "darwin") {
      child = spawn(
        "dns-sd",
        ["-R", serviceName, "_mangosteen._tcp", "local", String(opts.port), "v=1", `rid=${ridHash8}`],
        { stdio: "ignore" },
      );
    } else if (process.platform === "linux") {
      child = spawn(
        "avahi-publish-service",
        [serviceName, "_mangosteen._tcp", String(opts.port), "v=1", `rid=${ridHash8}`],
        { stdio: "ignore" },
      );
    }
    child?.on("error", () => {
      // Missing avahi-publish-service / dns-sd is expected in minimal Linux/WSL environments.
      child = null;
    });
    child?.unref?.();
  } catch {
    child = null;
  }

  return {
    stop() {
      if (!child) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited helper.
      }
      child = null;
    },
  };
}
