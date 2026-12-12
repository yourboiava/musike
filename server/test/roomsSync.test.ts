import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";

// Rooms through the real server: two accounts, each with a device on /api/sync (sync.ts and rooms.ts together).
const dataDir = mkdtempSync(path.join(tmpdir(), "musikava-rooms-"));
process.env.MUSIKAVA_DATA_DIR = dataDir;
process.env.MUSIKAVA_CACHE_DIR = path.join(dataDir, "cache");
process.env.MUSIKAVA_AUTH = "on";
process.env.MUSIKAVA_BACKUPS = "0";
process.env.MUSIKAVA_UPDATE_REPO = "";
const { startServer } = await import("../src/app.js");

let server: Awaited<ReturnType<typeof startServer>>;
let base = "";
const sockets: WebSocket[] = [];

const json = (cookie: string, body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body),
});
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];

let owner = "";
let guest = "";

before(async () => {
  server = await startServer({ port: 0, host: "127.0.0.1", portFallback: true });
  base = `http://127.0.0.1:${server.port}`;
  owner = cookieOf(await fetch(`${base}/api/auth/setup`, json("", { code: server.setupCode, username: "ava", password: "a long password" })));
  const made = (await (await fetch(`${base}/api/users`, json(owner, { username: "bea", role: "user" }))).json()) as { password: string };
  guest = cookieOf(await fetch(`${base}/api/auth/login`, json("", { username: "bea", password: made.password })));
  const changed = await fetch(`${base}/api/auth/password`, json(guest, { current: made.password, password: "another long password" }));
  assert.equal(changed.status, 200);
});

after(async () => {
  for (const s of sockets) s.terminate();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

type Msg = Record<string, unknown> & { type: string };

/** A device of the account with this cookie, connected and said hello; `next(type)` waits for a message. */
async function device(cookie: string, id: string, state: unknown = null) {
  const { ticket } = (await (await fetch(`${base}/api/sync/ticket`, json(cookie, {}))).json()) as { ticket: string };
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/sync?ticket=${ticket}`);
  sockets.push(ws);
  const inbox: Msg[] = [];
  const waiting: { type: string; ok: (m: Msg) => boolean; done: (m: Msg) => void }[] = [];
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw)) as Msg;
    const w = waiting.findIndex((x) => x.type === m.type && x.ok(m));
    if (w >= 0) waiting.splice(w, 1)[0].done(m);
    else inbox.push(m);
  });
  await new Promise((ok) => ws.once("open", ok));
  ws.send(JSON.stringify({ type: "hello", id, name: "Test", state }));
  return {
    send: (m: object) => ws.send(JSON.stringify(m)),
    next: (type: string, ok: (m: Msg) => boolean = () => true) =>
      new Promise<Msg>((done, fail) => {
        const i = inbox.findIndex((m) => m.type === type && ok(m));
        if (i >= 0) return done(inbox.splice(i, 1)[0]);
        const timer = setTimeout(() => fail(new Error(`no ${type}`)), 3000);
        waiting.push({ type, ok, done: (m) => (clearTimeout(timer), done(m)) });
      }),
  };
}

const track = { id: "dQw4w9WgXcQ", title: "Song", artist: "Someone", duration: 212, thumb: "", art: "", kind: "song" };
const room = (m: Msg) => m.room as Record<string, unknown> | null;

test("another account's device asks, gets in, adds a track and votes the host's track away", async () => {
  const host = await device(owner, "host-device-1", { track, playing: true, position: 3, duration: 212, index: 0 });
  const bea = await device(guest, "guest-device-1");
  host.send({ type: "room.open", name: "Festa" });
  const listed = await bea.next("rooms", (m) => (m.rooms as unknown[]).length === 1);
  const info = (listed.rooms as { id: string; who: string; track: { id: string } }[])[0];
  assert.equal(info.who, "ava");
  assert.equal(info.track.id, track.id);

  bea.send({ type: "room.join", room: info.id });
  const asked = await host.next("room", (m) => !!(room(m)?.requests as unknown[] | undefined)?.length);
  const request = (room(asked)!.requests as { id: string; who: string }[])[0];
  assert.equal(request.who, "bea");
  host.send({ type: "room.answer", guest: request.id, accept: true });
  await bea.next("room", (m) => room(m)?.role === "guest");

  bea.send({ type: "room.add", track: { ...track, id: "9bZkp7q19f0", title: "Other" } });
  const added = await host.next("room.add");
  assert.equal((added.track as { title: string }).title, "Other");
  assert.equal(added.who, "bea");

  // The only guest: one vote is a majority.
  bea.send({ type: "room.vote" });
  await host.next("room.skip");

  host.send({ type: "room.close" });
  const ended = await bea.next("room", (m) => m.room === null);
  assert.equal(ended.reason, "closed");
});
