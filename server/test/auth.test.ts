import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// The server with accounts on, in a data folder of its own; config.ts reads the environment when first imported.
const dataDir = mkdtempSync(path.join(tmpdir(), "musikava-test-"));
process.env.MUSIKAVA_DATA_DIR = dataDir;
process.env.MUSIKAVA_CACHE_DIR = path.join(dataDir, "cache");
process.env.MUSIKAVA_AUTH = "on";
process.env.MUSIKAVA_BACKUPS = "0";
process.env.MUSIKAVA_UPDATE_REPO = "";
// An app update the server keeps (appUpdates.ts), as if fetched from the latest release.
mkdirSync(path.join(dataDir, "updates"));
writeFileSync(path.join(dataDir, "updates", "android-app.apk"), "APK");
writeFileSync(
  path.join(dataDir, "updates", "manifest.json"),
  JSON.stringify({ android: { name: "android-app.apk", size: 3, date: 0, tag: "t" }, windows: null, ios: null }),
);
const { startServer } = await import("../src/app.js");

let server: Awaited<ReturnType<typeof startServer>>;
let base = "";
let cookie = "";

before(async () => {
  server = await startServer({ port: 0, host: "127.0.0.1", portFallback: true });
  base = `http://127.0.0.1:${server.port}`;
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: server.setupCode, username: "owner", password: "a long password" }),
  });
  assert.equal(res.status, 200);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
});

after(async () => {
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("the API needs a session", async () => {
  assert.equal((await fetch(`${base}/api/library`)).status, 401);
  assert.equal((await fetch(`${base}/api/library`, { headers: { cookie } })).status, 200);
});

test("a percent-encoded /api/ needs a session too", async () => {
  for (const p of ["/%61pi/library", "/ap%69/library", "/%61pi/sync/ticket"]) {
    const res = await fetch(`${base}${p}`, { method: p.includes("ticket") ? "POST" : "GET" });
    assert.equal(res.status, 401, p);
  }
  const wipe = await fetch(`${base}/%61pi/library/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ backup: { format: "musikava-backup", version: 1, library: {} }, mode: "replace" }),
  });
  assert.equal(wipe.status, 401);
});

test("a write from another site is refused, however the path is spelled", async () => {
  const res = await fetch(`${base}/%61pi/recent`, {
    method: "DELETE",
    headers: { cookie, origin: "http://evil.example" },
  });
  assert.equal(res.status, 403);
});

test("a stream link signed for one track doesn't open another", async () => {
  const link = (await (await fetch(`${base}/api/auth/stream-link`, { method: "POST", headers: { cookie } })).json()) as {
    session: string;
    expiresAt: number;
    key: string;
  };
  const sig = createHmac("sha256", link.key).update("AAAAAAAAAAA/audio").digest("base64url");
  const st = `${link.session}.${link.expiresAt}.${sig}`;
  assert.equal((await fetch(`${base}/api/stream/BBBBBBBBBBB/audio?st=${st}`)).status, 401);
  assert.equal((await fetch(`${base}/%61pi/stream/BBBBBBBBBBB/audio?st=${st}`)).status, 401);
});

test("an app update opens with its signed link only, and only for that app", async () => {
  assert.equal((await fetch(`${base}/api/app/file/android`)).status, 401);
  const { path: link } = (await (
    await fetch(`${base}/api/app/updates/android/link`, { method: "POST", headers: { cookie } })
  ).json()) as { path: string };
  const res = await fetch(`${base}${link}`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "APK");
  assert.equal((await fetch(`${base}${link.replace("/android?", "/windows?")}`)).status, 401);
});
