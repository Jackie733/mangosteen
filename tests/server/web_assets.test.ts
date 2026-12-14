import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createWebAssets, type WebAssets } from "../../src/server/web_assets.ts";

const dirs: string[] = [];
const html = "<!doctype html><html><body><div id='root'>执行洞察</div></body></html>";
const css = "body { margin: 0; }\n.insight { color: rebeccapurple; }\n";
const source = `
const readableExecutionInsightLabel = process.env.NODE_ENV === "production"
  ? "PRODUCTION_ONLY"
  : "DEVELOPMENT_ONLY";
document.body.dataset.mode = readableExecutionInsightLabel;
document.body.dataset.label = "执行洞察";
`;

function makeWebDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-web-delivery-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), html);
  fs.writeFileSync(path.join(dir, "styles.css"), css);
  fs.writeFileSync(path.join(dir, "app.ts"), source);
  return dir;
}

function request(assets: WebAssets, pathname: string, init?: RequestInit): Promise<Response> {
  const url = new URL(pathname, "http://localhost");
  return assets.fetch(new Request(url, init), url);
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Web asset delivery", () => {
  test("production minifies and removes development branches while development stays readable", async () => {
    const production = await createWebAssets(makeWebDir(), false, () => {});
    const development = await createWebAssets(makeWebDir(), true, () => {});
    const prodJs = await (await request(production, "/app.js")).text();
    const devJs = await (await request(development, "/app.js")).text();
    expect(prodJs).toContain("PRODUCTION_ONLY");
    expect(prodJs).not.toContain("DEVELOPMENT_ONLY");
    expect(prodJs).not.toContain("process.env.NODE_ENV");
    expect(devJs).toContain("DEVELOPMENT_ONLY");
    expect(devJs).toContain("readableExecutionInsightLabel");
    expect(prodJs.length).toBeLessThan(devJs.length);
  });

  for (const pathname of ["/app.js", "/styles.css"]) {
    test(`${pathname} serves equal gzip/identity content with representation-specific validators`, async () => {
      const assets = await createWebAssets(makeWebDir(), false, () => {});
      const identity = await request(assets, pathname);
      const gzip = await request(assets, pathname, { headers: { "Accept-Encoding": "br, gzip" } });
      const plainBytes = new Uint8Array(await identity.arrayBuffer());
      const compressedBytes = new Uint8Array(await gzip.arrayBuffer());
      expect(identity.status).toBe(200);
      expect(gzip.status).toBe(200);
      expect(identity.headers.get("Content-Encoding")).toBeNull();
      expect(gzip.headers.get("Content-Encoding")).toBe("gzip");
      expect(Bun.gunzipSync(compressedBytes)).toEqual(plainBytes);
      expect(identity.headers.get("Content-Length")).toBe(String(plainBytes.byteLength));
      expect(gzip.headers.get("Content-Length")).toBe(String(compressedBytes.byteLength));
      expect(identity.headers.get("Content-Type")).toBe(gzip.headers.get("Content-Type"));
      for (const response of [identity, gzip]) {
        expect(response.headers.get("Cache-Control")).toBe("no-cache");
        expect(response.headers.get("Vary")).toBe("Accept-Encoding");
        expect(response.headers.get("ETag")).toMatch(/^"[a-f0-9]{64}"$/);
      }
      expect(identity.headers.get("ETag")).not.toBe(gzip.headers.get("ETag"));
    });

    test(`${pathname} revalidates GET and HEAD without a response body`, async () => {
      const assets = await createWebAssets(makeWebDir(), false, () => {});
      for (const encoding of ["identity", "gzip"]) {
        const headers = { "Accept-Encoding": encoding };
        const initial = await request(assets, pathname, { headers });
        const etag = initial.headers.get("ETag")!;
        const head = await request(assets, pathname, { method: "HEAD", headers });
        expect(head.status).toBe(200);
        expect(await head.text()).toBe("");
        for (const name of ["ETag", "Content-Length", "Content-Type", "Content-Encoding", "Vary", "Cache-Control"]) {
          expect(head.headers.get(name)).toBe(initial.headers.get(name));
        }
        for (const method of ["GET", "HEAD"]) {
          const unchanged = await request(assets, pathname, {
            method,
            headers: { ...headers, "If-None-Match": `"not-current", W/${etag}` },
          });
          expect(unchanged.status).toBe(304);
          expect(await unchanged.text()).toBe("");
          expect(unchanged.headers.get("ETag")).toBe(etag);
          expect(unchanged.headers.get("Vary")).toBe("Accept-Encoding");
          expect(unchanged.headers.get("Cache-Control")).toBe("no-cache");
          expect(unchanged.headers.get("Content-Encoding")).toBe(initial.headers.get("Content-Encoding"));
        }
        const wildcard = await request(assets, pathname, {
          headers: { ...headers, "If-None-Match": "*" },
        });
        expect(wildcard.status).toBe(304);
      }
      const identity = await request(assets, pathname);
      const differentRepresentation = await request(assets, pathname, {
        headers: { "Accept-Encoding": "gzip", "If-None-Match": identity.headers.get("ETag")! },
      });
      expect(differentRepresentation.status).toBe(200);
    });
  }

  test("encoding negotiation respects explicit exclusions, wildcards, and quality preferences", async () => {
    const assets = await createWebAssets(makeWebDir(), false, () => {});
    const cases: Array<[string, string | null, number]> = [
      ["gzip;q=0", null, 200],
      ["*", "gzip", 200],
      ["*;q=1, gzip;q=0", null, 200],
      ["gzip;q=0.5, identity;q=1", null, 200],
      ["GZip ; q=1, identity;q=0.2", "gzip", 200],
      ["*;q=0, gzip;q=1", "gzip", 200],
      ["gzip;q=0, identity;q=0", null, 406],
    ];
    for (const [encoding, contentEncoding, status] of cases) {
      const response = await request(assets, "/app.js", { headers: { "Accept-Encoding": encoding } });
      expect(response.status).toBe(status);
      expect(response.headers.get("Content-Encoding")).toBe(contentEncoding);
      expect(response.headers.get("Vary")).toBe("Accept-Encoding");
    }
  });

  test("initial production cache remains stable until reload, which replaces both representations and future instances", async () => {
    const dir = makeWebDir();
    const first = await createWebAssets(dir, false, () => {});
    const original = new Map<string, string>();
    for (const pathname of ["/app.js", "/styles.css"]) {
      for (const encoding of ["identity", "gzip"]) {
        const response = await request(first, pathname, { headers: { "Accept-Encoding": encoding } });
        original.set(`${pathname}:${encoding}`, response.headers.get("ETag")!);
      }
    }
    fs.writeFileSync(path.join(dir, "app.ts"), 'document.body.dataset.mode = "AFTER_RELOAD";\n');
    fs.writeFileSync(path.join(dir, "styles.css"), ".after-reload { color: red; }\n");
    const second = await createWebAssets(dir, false, () => {});
    const beforeReload = await request(second, "/app.js");
    expect(beforeReload.headers.get("ETag")).toBe(original.get("/app.js:identity")!);
    expect(await second.reloadWebBundle({ broadcast: false })).toEqual({ reloaded: true });
    const third = await createWebAssets(dir, false, () => {});
    for (const pathname of ["/app.js", "/styles.css"]) {
      for (const encoding of ["identity", "gzip"]) {
        const oldEtag = original.get(`${pathname}:${encoding}`)!;
        const headers = { "Accept-Encoding": encoding, "If-None-Match": oldEtag };
        const refreshed = await request(second, pathname, { headers });
        expect(refreshed.status).toBe(200);
        expect(refreshed.headers.get("ETag")).not.toBe(oldEtag);
        const bytes = new Uint8Array(await refreshed.arrayBuffer());
        const text = new TextDecoder().decode(encoding === "gzip" ? Bun.gunzipSync(bytes) : bytes);
        expect(text).toContain(pathname === "/app.js" ? "AFTER_RELOAD" : "after-reload");
        const nextInstance = await request(third, pathname, { headers });
        expect(nextInstance.headers.get("ETag")).toBe(refreshed.headers.get("ETag"));
      }
    }
  });

  test("development rebuilds edited sources on the next request without explicit reload", async () => {
    const dir = makeWebDir();
    const assets = await createWebAssets(dir, true, () => {});
    const before = await request(assets, "/app.js");
    fs.writeFileSync(path.join(dir, "app.ts"), 'document.body.dataset.mode = "LIVE_EDIT";\n');
    const after = await request(assets, "/app.js", { headers: { "If-None-Match": before.headers.get("ETag")! } });
    expect(after.status).toBe(200);
    expect(after.headers.get("ETag")).not.toBe(before.headers.get("ETag"));
    expect(await after.text()).toContain("LIVE_EDIT");
  });

  test("HTML and missing-bundle fallback stay no-store, including bodyless HEAD", async () => {
    const completeDir = makeWebDir();
    const missingDir = makeWebDir();
    fs.unlinkSync(path.join(missingDir, "app.ts"));
    for (const dir of [completeDir, missingDir]) {
      const assets = await createWebAssets(dir, false, () => {});
      for (const pathname of ["/", "/execution-insights"]) {
        const get = await request(assets, pathname, { headers: { "Accept-Encoding": "gzip", "If-None-Match": "*" } });
        expect(get.status).toBe(200);
        expect(get.headers.get("Cache-Control")).toBe("no-store");
        expect(get.headers.get("ETag")).toBeNull();
        expect(get.headers.get("Content-Encoding")).toBeNull();
        expect(await get.text()).toContain(dir === completeDir ? "执行洞察" : "Web UI assets not built yet.");
        const head = await request(assets, pathname, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("Cache-Control")).toBe("no-store");
        expect(await head.text()).toBe("");
      }
    }
  });
});
