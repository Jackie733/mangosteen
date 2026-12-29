import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertMobileClientAuthorized,
  computeRelayMailboxId,
  ensureMobileIdentity,
  findPairedMobileClientByPublicKey,
  listPairedMobileClients,
  PairingInviteStore,
  parsePairingUri,
  readMobileConfig,
  revokePairedMobileClient,
  updatePairedMobileClientPolicy,
  writeMobileConfig,
} from "../../src/core/mobile_auth.ts";
import { generateX25519KeyPair } from "../../src/core/noise_e2ee.ts";

const tempDirs: string[] = [];

function makeHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-mobile-auth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mobile_auth", () => {
  test("persists stable X25519 identity (0600) and rejects corrupt identity files", () => {
    const hubDir = makeHubDir();
    const first = ensureMobileIdentity(hubDir);
    const second = ensureMobileIdentity(hubDir);
    expect(second.publicKeyB64).toBe(first.publicKeyB64);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(computeRelayMailboxId("rt-1", first.publicKeyB64)).toHaveLength(32);

    // Corrupt file must fail loudly, never silently rotate keys
    fs.writeFileSync(path.join(hubDir, "mobile_identity.json"), JSON.stringify({ schemaVersion: 1, broken: true }));
    expect(() => ensureMobileIdentity(hubDir)).toThrow(/损坏/);
  });

  test("single-use pairing invite lifecycle, URI parsing, expiry, reuse rejection, and revocation", async () => {
    const hubDir = makeHubDir();
    const identity = ensureMobileIdentity(hubDir);
    let now = 1_700_000_000_000;
    const invites = new PairingInviteStore({ now: () => now });

    const created = invites.createInvite({
      runtimeId: "11111111-1111-4111-8111-111111111111",
      runtimePublicKeyB64: identity.publicKeyB64,
      relayUrl: "wss://relay.mgs.example.com/v1",
      lanAddress: "192.168.1.20:4318",
      ttlMs: 60_000,
    });
    expect(created.uri.startsWith("mangosteen://pair#")).toBe(true);
    expect(created.uri).not.toContain(identity.keyPair.privateKey.toString("base64url"));

    const parsed = parsePairingUri(created.uri);
    expect(parsed.runtimeId).toBe("11111111-1111-4111-8111-111111111111");
    expect(parsed.runtimePublicKey.equals(identity.keyPair.publicKey)).toBe(true);
    expect(parsed.inviteId).toBe(created.inviteId);
    expect(parsed.relayUrl).toBe("wss://relay.mgs.example.com/v1");
    expect(parsed.lanAddress).toBe("192.168.1.20:4318");

    const iphoneKey = generateX25519KeyPair();
    const decisionPromise = invites.claimForApproval(created.inviteId, {
      clientPublicKey: iphoneKey.publicKey,
      clientName: "Jackie iPhone",
      sasCode: "582913",
    });

    // Duplicate scan of same invite must fail immediately
    expect(() =>
      invites.claimForApproval(created.inviteId, {
        clientPublicKey: generateX25519KeyPair().publicKey,
        clientName: "Attacker",
        sasCode: "000000",
      }),
    ).toThrow(/重复使用/);

    const approved = await invites.approve(created.inviteId, {
      hubDir,
      policy: { projectScope: "allowlist", allowedProjectIds: ["proj-a"], canChat: true, canElicit: true, canDeliver: false },
    });
    const decision = await decisionPromise;
    expect(decision.approved).toBe(true);
    expect(listPairedMobileClients(hubDir)).toHaveLength(1);
    expect(findPairedMobileClientByPublicKey(iphoneKey.publicKey, hubDir)?.id).toBe(approved.id);

    // Authorization checks
    expect(() => assertMobileClientAuthorized(approved, "read", "proj-a")).not.toThrow();
    expect(() => assertMobileClientAuthorized(approved, "chat", "proj-a")).not.toThrow();
    expect(() => assertMobileClientAuthorized(approved, "read", "proj-b")).toThrow(/未被授权访问项目/);
    expect(() => assertMobileClientAuthorized(approved, "deliver", "proj-a")).toThrow(/Git 交付权限/);
    expect(() => assertMobileClientAuthorized(approved, "terminal", "proj-a")).toThrow(/远程终端/);
    expect(() => assertMobileClientAuthorized(approved, "admin")).toThrow(/本地高权限管理面/);

    // Policy update rejects canTerminal: true
    await expect(
      updatePairedMobileClientPolicy(approved.id, { policy: { canTerminal: true as unknown as false } }, hubDir),
    ).rejects.toThrow(/远程终端/);

    // Revocation removes client permanently
    const rev = await revokePairedMobileClient(approved.id, hubDir);
    expect(rev.revoked).toBe(true);
    expect(findPairedMobileClientByPublicKey(iphoneKey.publicKey, hubDir)).toBeNull();

    // Expiry check
    const inv2 = invites.createInvite({
      runtimeId: "11111111-1111-4111-8111-111111111111",
      runtimePublicKeyB64: identity.publicKeyB64,
      ttlMs: 10_000,
    });
    now += 15_000;
    expect(() =>
      invites.claimForApproval(inv2.inviteId, {
        clientPublicKey: iphoneKey.publicKey,
        clientName: "Late iPhone",
        sasCode: "111222",
      }),
    ).toThrow(/过期/);
  });

  test("persists relay and Bark E2EE push config with validation", async () => {
    const hubDir = makeHubDir();
    const keyB64 = Buffer.alloc(32, 7).toString("base64url");
    const saved = await writeMobileConfig(
      {
        relayUrl: "wss://relay.example.com/v1/",
        relayToken: "secret-token",
        bark: {
          enabled: true,
          serverUrl: "https://bark.example.com/",
          deviceKey: "dev-key-1",
          encryptionKeyB64: keyB64,
        },
      },
      hubDir,
    );
    expect(saved.relayUrl).toBe("wss://relay.example.com/v1");
    expect(saved.bark?.serverUrl).toBe("https://bark.example.com");
    expect(readMobileConfig(hubDir).bark?.encryptionKeyB64).toBe(keyB64);
  });
});
