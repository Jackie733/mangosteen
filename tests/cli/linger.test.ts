import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import {
  ensureUserLinger,
  formatLingerStatusLines,
  formatManualLingerCommand,
  probeUserLinger,
  resolveLingerUser,
} from "../../src/cli/linger.ts";

describe("Linux systemd-logind linger helper", () => {
  test("resolveLingerUser trusts actual process UID over mismatched USER/LOGNAME, supports explicit username and mocked UIDs, and rejects unsafe values", () => {
    expect(resolveLingerUser({ username: "alice" })).toBe("alice");
    expect(resolveLingerUser({ username: "root" })).toBe("root");
    expect(resolveLingerUser({ username: "alice@corp.local" })).toBe("alice@corp.local");
    expect(resolveLingerUser({ username: "-badflag" })).toBeNull();
    expect(resolveLingerUser({ username: "bad user" })).toBeNull();
    expect(resolveLingerUser({ username: "bad\nuser" })).toBeNull();
    expect(resolveLingerUser({ username: "bad;rm" })).toBeNull();

    // F-1: Passing a copied env with mismatched USER/LOGNAME must still resolve the actual process UID's account.
    const expectedProcessUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return typeof process.getuid === "function" ? String(process.getuid()) : "nobody";
      }
    })();
    expect(
      resolveLingerUser({ env: { USER: "nobody", LOGNAME: "nobody" } }),
    ).toBe(expectedProcessUser);
    if (typeof process.getuid === "function") {
      expect(
        resolveLingerUser({ env: { USER: "nobody", LOGNAME: "nobody" }, uid: process.getuid() }),
      ).toBe(expectedProcessUser);
    }

    // Mocked non-current UID falls back cleanly to injected env / numeric UID.
    expect(
      resolveLingerUser({ env: { USER: "bob", LOGNAME: "other" }, uid: 999999 }),
    ).toBe("bob");
    expect(
      resolveLingerUser({ env: { LOGNAME: "carol" }, uid: 999999 }),
    ).toBe("carol");
    expect(
      resolveLingerUser({ env: {}, uid: 999999 }),
    ).toBe("999999");

    expect(formatManualLingerCommand("alice")).toBe("sudo loginctl enable-linger alice");
    expect(formatManualLingerCommand("alice@corp.local")).toBe("sudo loginctl enable-linger 'alice@corp.local'");
    expect(formatManualLingerCommand("-bad")).toBeNull();
    expect(formatManualLingerCommand(null)).toBeNull();
  });

  test("probeUserLinger classifies enabled, disabled, non-PAM NoSuchUser, ENOENT and bus errors accurately", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];

    const enabled = await probeUserLinger({
      username: "alice",
      runCommand: async (command, args) => {
        calls.push({ command, args });
        return { exitCode: 0, stdout: "Linger=yes\n", stderr: "" };
      },
    });
    expect(enabled).toEqual({ linger: "enabled", user: "alice" });
    expect(calls[0]).toEqual({ command: "loginctl", args: ["--property=Linger", "show-user", "alice"] });

    const disabled = await probeUserLinger({
      username: "alice",
      runCommand: async () => ({ exitCode: 0, stdout: "Linger=no\n", stderr: "" }),
    });
    expect(disabled.linger).toBe("disabled");
    expect(disabled.lingerWarning).toContain("断开会话或注销后不保活");
    expect(disabled.lingerWarning).toContain("sudo loginctl enable-linger alice");

    // WSL2 / non-PAM sessions often report NoSuchUser when not lingering yet.
    const nonPamDisabled = await probeUserLinger({
      username: "alice",
      runCommand: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Failed to get user: User ID 1000 is not logged in or lingering\n",
      }),
    });
    expect(nonPamDisabled.linger).toBe("disabled");
    expect(nonPamDisabled.lingerWarning).toContain("sudo loginctl enable-linger alice");

    const missingBin = await probeUserLinger({
      username: "alice",
      runCommand: async () => {
        throw new Error("spawn loginctl ENOENT");
      },
    });
    expect(missingBin.linger).toBe("unavailable");
    expect(missingBin.lingerWarning).toContain("未找到 loginctl");
    expect(missingBin.lingerWarning).toContain("断开会话或注销后不保活");

    const noSystemd = await probeUserLinger({
      username: "alice",
      runCommand: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "System has not been booted with systemd as init system (PID 1). Can't operate.\n",
      }),
    });
    expect(noSystemd.linger).toBe("unavailable");
    expect(noSystemd.lingerWarning).toContain("System has not been booted with systemd");

    const emptyOutput = await probeUserLinger({
      username: "alice",
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(emptyOutput.linger).toBe("unavailable");
  });

  test("ensureUserLinger enables passwordlessly, skips idempotently when enabled, and honors --no-linger", async () => {
    let lingering = false;
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand = async (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args.includes("show-user")) {
        return { exitCode: 0, stdout: `Linger=${lingering ? "yes" : "no"}\n`, stderr: "" };
      }
      if (args.includes("enable-linger")) {
        lingering = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    // --no-linger skips enabling when disabled.
    const skipped = await ensureUserLinger({ username: "alice", noLinger: true, runCommand });
    expect(skipped.linger).toBe("disabled");
    expect(skipped.lingerWarning).toContain("--no-linger");
    expect(skipped.lingerWarning).toContain("断开会话或注销后不保活");
    expect(skipped.lingerWarning).toContain("sudo loginctl enable-linger alice");
    expect(calls.some((c) => c.args.includes("enable-linger") || c.args.includes("disable-linger"))).toBe(false);

    // Default enables linger with --no-ask-password and never invokes sudo.
    calls.length = 0;
    const enabled = await ensureUserLinger({ username: "alice", runCommand });
    expect(enabled).toEqual({ linger: "enabled", user: "alice" });
    expect(calls).toEqual([
      { command: "loginctl", args: ["--property=Linger", "show-user", "alice"] },
      { command: "loginctl", args: ["--no-ask-password", "enable-linger", "alice"] },
      { command: "loginctl", args: ["--property=Linger", "show-user", "alice"] },
    ]);
    expect(calls.some((c) => c.command === "sudo")).toBe(false);

    // Already enabled -> idempotent skip.
    calls.length = 0;
    const repeat = await ensureUserLinger({ username: "alice", runCommand });
    expect(repeat).toEqual({ linger: "enabled", user: "alice" });
    expect(calls).toEqual([{ command: "loginctl", args: ["--property=Linger", "show-user", "alice"] }]);

    // --no-linger never disables already-enabled linger.
    calls.length = 0;
    const keepEnabled = await ensureUserLinger({ username: "alice", noLinger: true, runCommand });
    expect(keepEnabled).toEqual({ linger: "enabled", user: "alice" });
    expect(calls.some((c) => c.args.includes("disable-linger"))).toBe(false);
  });

  test("ensureUserLinger degrades cleanly without throwing on polkit denial or missing loginctl", async () => {
    const deniedCalls: string[][] = [];
    const denied = await ensureUserLinger({
      username: "alice",
      runCommand: async (cmd, args) => {
        deniedCalls.push([cmd, ...args]);
        if (args.includes("show-user")) {
          return { exitCode: 0, stdout: "Linger=no\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "Could not enable linger: Interactive authentication required.\n" };
      },
    });
    expect(denied.linger).toBe("disabled");
    expect(denied.lingerWarning).toContain("Interactive authentication required");
    expect(denied.lingerWarning).toContain("断开会话或注销后不保活");
    expect(denied.lingerWarning).toContain("sudo loginctl enable-linger alice");
    expect(deniedCalls.some((c) => c[0] === "sudo")).toBe(false);

    const unavailableCalls: string[][] = [];
    const unavailable = await ensureUserLinger({
      username: "alice",
      runCommand: async (cmd, args) => {
        unavailableCalls.push([cmd, ...args]);
        throw new Error("spawn loginctl ENOENT");
      },
    });
    expect(unavailable.linger).toBe("unavailable");
    expect(unavailable.lingerWarning).toContain("未找到 loginctl");
    expect(unavailable.lingerWarning).toContain("sudo loginctl enable-linger alice");
    // Does not attempt enable-linger when probe already found loginctl unavailable.
    expect(unavailableCalls).toHaveLength(1);
  });

  test("ensureUserLinger re-probes after enable-linger timeout/failure and reports enabled or unavailable honestly", async () => {
    // F-3 case 1: enable-linger times out (throws) AFTER system already applied Linger=yes.
    let applied = false;
    const timeoutThenEnabled = await ensureUserLinger({
      username: "alice",
      runCommand: async (_cmd, args) => {
        if (args.includes("show-user")) {
          return { exitCode: 0, stdout: `Linger=${applied ? "yes" : "no"}\n`, stderr: "" };
        }
        if (args.includes("enable-linger")) {
          applied = true;
          throw new Error("Command failed: loginctl --no-ask-password enable-linger alice (ETIMEDOUT)");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(timeoutThenEnabled).toEqual({ linger: "enabled", user: "alice" });

    // F-3 case 2: enable-linger exits non-zero (killed on timeout) AFTER system applied Linger=yes.
    let appliedNonZero = false;
    const nonZeroThenEnabled = await ensureUserLinger({
      username: "alice",
      runCommand: async (_cmd, args) => {
        if (args.includes("show-user")) {
          return { exitCode: 0, stdout: `Linger=${appliedNonZero ? "yes" : "no"}\n`, stderr: "" };
        }
        if (args.includes("enable-linger")) {
          appliedNonZero = true;
          return { exitCode: 1, stdout: "", stderr: "Command timed out" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(nonZeroThenEnabled).toEqual({ linger: "enabled", user: "alice" });

    // F-3 case 3: enable-linger times out AND follow-up probe cannot confirm state -> returns unavailable, not disabled.
    let probeCount = 0;
    const timeoutThenUnknown = await ensureUserLinger({
      username: "alice",
      runCommand: async (_cmd, args) => {
        if (args.includes("show-user")) {
          probeCount += 1;
          if (probeCount === 1) return { exitCode: 0, stdout: "Linger=no\n", stderr: "" };
          return { exitCode: 1, stdout: "", stderr: "Failed to connect to bus: Connection timed out" };
        }
        throw new Error("Command timed out");
      },
    });
    expect(timeoutThenUnknown.linger).toBe("unavailable");
    expect(timeoutThenUnknown.lingerWarning).toContain("Command timed out");
    expect(timeoutThenUnknown.lingerWarning).toContain("断开会话或注销后不保活");
    expect(timeoutThenUnknown.lingerWarning).toContain("sudo loginctl enable-linger alice");
  });

  test("formatLingerStatusLines omits lines when undefined and formats enabled/disabled/unavailable clearly", () => {
    expect(formatLingerStatusLines(undefined)).toEqual([]);
    expect(formatLingerStatusLines("enabled")).toEqual(["  会话保活 (linger)：已启用"]);
    expect(formatLingerStatusLines("disabled", "hint text")).toEqual([
      "  会话保活 (linger)：未启用（断开会话或注销后不保活）",
      "  提示：hint text",
    ]);
    expect(formatLingerStatusLines("unavailable", "no bus")).toEqual([
      "  会话保活 (linger)：不可用（断开会话或注销后不保活）",
      "  提示：no bus",
    ]);
  });
});
