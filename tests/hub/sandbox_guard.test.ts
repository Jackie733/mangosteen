import { describe, expect, test } from "bun:test";
import { buildLocalNoProxyEnv, buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";

describe("env_sanitizer (local high-trust minimal blacklist)", () => {
  test("strips Mangosteen Hub internal control-plane secrets while preserving developer toolchain & MCP env", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/dev",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      HTTP_PROXY: "http://user:pass@corp-proxy:8080",
      GH_TOKEN: "ghp_real_dev_token",
      NPM_TOKEN: "npm_real_dev_token",
      DATABASE_URL: "postgres://localhost/app",
      CUSTOM_MCP_API_KEY: "mcp_key_123",
      MANGOSTEEN_AUTH_TOKEN: "secret_auth",
      MANGOSTEEN_AUTH_PASSWORD: "secret_password",
      MANGOSTEEN_SESSION_SECRET: "secret_session",
      MANGOSTEEN_NODE_TOKEN: "secret_node",
      MANGOSTEEN_FEISHU_APP_SECRET: "secret_feishu",
      MANGOSTEEN_FEISHU_ENCRYPT_KEY: "secret_enc",
      MANGOSTEEN_FEISHU_VERIFICATION_TOKEN: "secret_verify",
      MANGOSTEEN_WEBHOOK_SECRET: "secret_webhook",
      MANGOSTEEN_HUB_SECRET_CUSTOM: "secret_custom",
    };

    const env = buildSanitizedChildEnv({
      purpose: "agent",
      harness: "codex",
      baseEnv,
      overrides: { MANGOSTEEN_TASK_ID: "task-1", PATH: "/custom/bin" },
    });

    expect(env.PATH).toBe("/custom/bin");
    expect(env.HOME).toBe("/home/dev");
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(env.HTTP_PROXY).toBe("http://user:pass@corp-proxy:8080");
    expect(env.GH_TOKEN).toBe("ghp_real_dev_token");
    expect(env.NPM_TOKEN).toBe("npm_real_dev_token");
    expect(env.DATABASE_URL).toBe("postgres://localhost/app");
    expect(env.CUSTOM_MCP_API_KEY).toBe("mcp_key_123");
    expect(env.MANGOSTEEN_TASK_ID).toBe("task-1");

    expect(env.MANGOSTEEN_AUTH_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_AUTH_PASSWORD).toBeUndefined();
    expect(env.MANGOSTEEN_SESSION_SECRET).toBeUndefined();
    expect(env.MANGOSTEEN_NODE_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_FEISHU_APP_SECRET).toBeUndefined();
    expect(env.MANGOSTEEN_FEISHU_ENCRYPT_KEY).toBeUndefined();
    expect(env.MANGOSTEEN_FEISHU_VERIFICATION_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_WEBHOOK_SECRET).toBeUndefined();
    expect(env.MANGOSTEEN_HUB_SECRET_CUSTOM).toBeUndefined();
  });

  test("buildLocalNoProxyEnv appends loopback hosts without duplicating existing entries", () => {
    const out = buildLocalNoProxyEnv({ NO_PROXY: "corp.internal,localhost" });
    expect(out.NO_PROXY).toBe("corp.internal,localhost,127.0.0.1,::1");
    expect(out.no_proxy).toBe(out.NO_PROXY);
  });
});
