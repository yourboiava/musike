import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseTags } from "../src/tags.js";

// The server with accounts and both music folders on, in a data folder of its own (config.ts reads the environment
// when first imported).
const dataDir = mkdtempSync(path.join(tmpdir(), "musikava-files-"));
const musicDir = path.join(dataDir, "music");
const savedDir = path.join(dataDir, "saved");
const outside = path.join(dataDir, "outside");
Object.assign(process.env, {
  MUSIKAVA_DATA_DIR: dataDir,
  MUSIKAVA_CACHE_DIR: path.join(dataDir, "cache"),
  MUSIKAVA_AUTH: "on",
  MUSIKAVA_BACKUPS: "0",
  MUSIKAVA_UPDATE_REPO: "",
  MUSIKAVA_MUSIC_DIR: musicDir,
  MUSIKAVA_SAVED_DIR: savedDir,
});

// ---- Tiny audio files with tags ----------------------------------------------------------------------------------------

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

function id3Frame(id: string, body: Buffer): Buffer {
  const head = Buffer.alloc(10);
  head.write(id, 0, "latin1");
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}
const id3Text = (s: string) => Buffer.concat([Buffer.from([3]), Buffer.from(s, "utf8")]);

/** An MP3 with ID3v2.3: title, artist, album and a JPEG cover, then some "audio". */
function mp3(title: string, artist: string, album: string): Buffer {
  const frames = Buffer.concat([
    id3Frame("TIT2", id3Text(title)),
    id3Frame("TPE1", id3Text(artist)),
    id3Frame("TALB", id3Text(album)),
    id3Frame("APIC", Buffer.concat([Buffer.from([0]), Buffer.from("image/jpeg\0", "latin1"), Buffer.from([3]), Buffer.from("\0"), JPEG])),
  ]);
  const size = frames.length;
  const head = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
  return Buffer.concat([head, frames, Buffer.alloc(2048, 0xaa)]);
}

/** A FLAC with a Vorbis comment and a picture block. */
function flac(): Buffer {
  const comment = (s: string) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(s.length);
    return Buffer.concat([b, Buffer.from(s)]);
  };
  const vendor = comment("test");
  const count = Buffer.alloc(4);
  count.writeUInt32LE(1);
  const vorbis = Buffer.concat([vendor, count, comment("TITLE=Flac song")]);
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const picture = Buffer.concat([u32(3), u32(10), Buffer.from("image/jpeg"), u32(0), u32(1), u32(1), u32(24), u32(0), u32(JPEG.length), JPEG]);
  const block = (type: number, body: Buffer, last: boolean) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | type, body.length >> 16, (body.length >> 8) & 0xff, body.length & 0xff]), body]);
  return Buffer.concat([Buffer.from("fLaC"), block(4, vorbis, false), block(6, picture, true)]);
}

/** An M4A with moov/udta/meta/ilst holding a title and a cover. */
function m4a(): Buffer {
  const box = (type: string, ...body: Buffer[]) => {
    const b = Buffer.concat(body);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(b.length + 8);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, b]);
  };
  const data = (flags: number, v: Buffer) => box("data", Buffer.from([0, 0, 0, flags, 0, 0, 0, 0]), v);
  const ilst = box("ilst", box("©nam", data(1, Buffer.from("M4a song"))), box("covr", data(13, JPEG)));
  const meta = box("meta", Buffer.alloc(4), box("hdlr", Buffer.alloc(25)), ilst);
  return Buffer.concat([box("ftyp", Buffer.from("M4A \0\0\0\0")), box("moov", box("udta", meta))]);
}

test("a cover inside the file is found in ID3, FLAC and MP4", () => {
  for (const [file, title] of [
    [mp3("Mp3 song", "A", "B"), "Mp3 song"],
    [flac(), "Flac song"],
    [m4a(), "M4a song"],
  ] as const) {
    const r = parseTags(new Uint8Array(file), file.length, true);
    assert.ok(r && !("need" in r), title);
    assert.equal(r.title, title);
    assert.equal(r.cover?.mime, "image/jpeg", title);
    assert.deepEqual(file.subarray(r.cover!.at, r.cover!.at + r.cover!.len), JPEG, title);
  }
});

// ---- The server --------------------------------------------------------------------------------------------------------

mkdirSync(path.join(musicDir, "By hand"), { recursive: true });
writeFileSync(path.join(musicDir, "By hand", "song.mp3"), mp3("Hand song", "Hand artist", "Hand album"));
writeFileSync(path.join(musicDir, "notes.txt"), "not music");
mkdirSync(outside, { recursive: true });
writeFileSync(path.join(outside, "secret.mp3"), mp3("Secret", "X", "Y"));
let linked = true;
try {
  symlinkSync(outside, path.join(musicDir, "link"), "junction");
} catch {
  linked = false; // No links allowed here (Windows without the right): that check is left out.
}
mkdirSync(savedDir, { recursive: true });
const SAVED = Buffer.concat([Buffer.from("saved-audio"), Buffer.alloc(100)]);
writeFileSync(path.join(savedDir, "Kept [AAAAAAAAAAA].m4a"), SAVED);

const { startServer } = await import("../src/app.js");
let server: Awaited<ReturnType<typeof startServer>>;
let base = "";
let owner = "";
let other = "";

interface FileInfo {
  id: string;
  title: string;
  artist: string;
  album?: string;
  videoId?: string;
  cover: boolean;
  mine: boolean;
  by: string | null;
  canEdit: boolean;
}

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;
const post = (url: string, cookie: string, body: unknown) =>
  fetch(`${base}${url}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
const list = async (cookie: string): Promise<FileInfo[]> => ((await (await fetch(`${base}/api/files`, { headers: { cookie } })).json()) as { files: FileInfo[] }).files;

before(async () => {
  server = await startServer({ port: 0, host: "127.0.0.1", portFallback: true });
  base = `http://127.0.0.1:${server.port}`;
  owner = cookieOf(await post("/api/auth/setup", "", { code: server.setupCode, username: "owner", password: "a long password" }));
  const made = (await (await post("/api/users", owner, { username: "friend", role: "user" })).json()) as { password: string };
  const first = cookieOf(await post("/api/auth/login", "", { username: "friend", password: made.password }));
  assert.equal((await post("/api/auth/password", first, { current: made.password, password: "another long password" })).status, 200);
  other = cookieOf(await post("/api/auth/login", "", { username: "friend", password: "another long password" }));
  // The first scan runs as the server starts.
  for (let i = 0; i < 50 && (await list(owner)).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
});

after(async () => {
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("files put in the folders by hand are listed, with their tags; nothing else, nothing through a link", async () => {
  const files = await list(owner);
  const titles = files.map((f) => f.title).sort();
  assert.deepEqual(titles, ["Hand song", "Kept [AAAAAAAAAAA]"]);
  if (linked) assert.ok(!titles.includes("Secret"));
  const hand = files.find((f) => f.title === "Hand song")!;
  assert.equal(hand.artist, "Hand artist");
  assert.equal(hand.cover, true);
  assert.equal(hand.mine, false);
  assert.equal(hand.canEdit, true, "an admin edits a file nobody uploaded");
  assert.equal((await list(other)).find((f) => f.id === hand.id)?.canEdit, false);
});

test("a file plays with Range from its id; an invented id or a path doesn't", async () => {
  const hand = (await list(owner)).find((f) => f.title === "Hand song")!;
  const res = await fetch(`${base}/api/stream/${hand.id}/audio`, { headers: { cookie: owner, range: "bytes=0-2" } });
  assert.equal(res.status, 206);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString("latin1"), "ID3");
  assert.equal((await fetch(`${base}/api/stream/srv:AAAAAAAAAAAAAAAA/audio`, { headers: { cookie: owner } })).status, 404);
  assert.equal((await fetch(`${base}/api/stream/srv:..%2F..%2Fsecret/audio`, { headers: { cookie: owner } })).status, 400);
});

test("a YouTube track the server saved plays from its disk", async () => {
  const res = await fetch(`${base}/api/stream/AAAAAAAAAAA/audio`, { headers: { cookie: owner } });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), SAVED);
  assert.equal((await list(owner)).find((f) => f.videoId === "AAAAAAAAAAA")?.title, "Kept [AAAAAAAAAAA]");
});

test("the cover comes from inside the file, without a session", async () => {
  const hand = (await list(owner)).find((f) => f.title === "Hand song")!;
  const res = await fetch(`${base}/api/files/${hand.id.slice(4)}/cover`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), JPEG);
});

test("an upload lands in the uploader's folder by its tags; only they change it", async () => {
  const up = await fetch(`${base}/api/files`, {
    method: "POST",
    headers: { cookie: other, "content-type": "application/octet-stream", "x-musikava-file-name": encodeURIComponent("../../evil.mp3") },
    body: mp3("Uploaded", "Up artist", "Up album"),
  });
  assert.equal(up.status, 200);
  const { file } = (await up.json()) as { file: FileInfo };
  assert.equal(file.title, "Uploaded");
  assert.equal(file.mine, true);
  const back = await fetch(`${base}/api/stream/${file.id}/audio`, { headers: { cookie: other, range: "bytes=0-2" } });
  assert.equal(back.status, 206);

  const patch = (cookie: string) =>
    fetch(`${base}/api/files/${file.id.slice(4)}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ title: "Renamed" }) });
  assert.equal((await patch(owner)).status, 403, "not even an admin renames someone's upload");
  const renamed = (await (await patch(other)).json()) as { file: FileInfo };
  assert.equal(renamed.file.title, "Renamed");

  const hand = (await list(other)).find((f) => f.title === "Hand song")!;
  assert.equal((await fetch(`${base}/api/files/${hand.id.slice(4)}`, { method: "DELETE", headers: { cookie: other } })).status, 403);
  assert.equal((await fetch(`${base}/api/files/${file.id.slice(4)}`, { method: "DELETE", headers: { cookie: owner } })).status, 204, "an admin deletes");
  assert.equal((await list(owner)).some((f) => f.id === file.id), false);
});

test("a file says who put it on the server, and N/A for an artist nobody knows", async () => {
  const up = await fetch(`${base}/api/files`, {
    method: "POST",
    headers: { cookie: other, "content-type": "application/octet-stream", "x-musikava-file-name": "untagged.mp3" },
    body: mp3("Zzqx untitled 93817", "", ""),
  });
  const { file } = (await up.json()) as { file: FileInfo };
  assert.equal(file.by, "friend");
  assert.equal(file.artist, "N/A");
  assert.equal((await list(owner)).find((f) => f.title === "Hand song")?.by, null, "put in the folder by hand: nobody");
  await fetch(`${base}/api/files/${file.id.slice(4)}`, { method: "DELETE", headers: { cookie: other } });
});

test("an upload in pieces: each where the last ended, only by who began it, then filed like any upload", async () => {
  const whole = mp3("In pieces", "Piece artist", "Piece album");
  const begun = await post("/api/files/uploads", other, { name: "piece.mp3" });
  assert.equal(begun.status, 200);
  const { id } = (await begun.json()) as { id: string };
  const put = (cookie: string, at: number, body: Buffer) =>
    fetch(`${base}/api/files/uploads/${id}?at=${at}`, { method: "PUT", headers: { cookie, "content-type": "application/octet-stream" }, body });
  const half = Math.floor(whole.length / 2);
  assert.equal((await put(owner, 0, whole.subarray(0, half))).status, 404, "someone else's upload");
  assert.deepEqual(await (await put(other, 0, whole.subarray(0, half))).json(), { size: half });
  assert.equal((await put(other, 0, whole.subarray(0, half))).status, 409, "the same piece twice is out of step");
  // The phones send pieces as base64 text (their HTTP bridge carries text only).
  const b64 = await fetch(`${base}/api/files/uploads/${id}?at=${half}`, {
    method: "PUT",
    headers: { cookie: other, "content-type": "application/x-musikava-base64" },
    body: whole.subarray(half).toString("base64"),
  });
  assert.deepEqual(await b64.json(), { size: whole.length });
  const done = await post(`/api/files/uploads/${id}/done`, other, { name: "piece.mp3" });
  assert.equal(done.status, 200);
  const { file } = (await done.json()) as { file: FileInfo };
  assert.equal(file.title, "In pieces");
  const back = await fetch(`${base}/api/stream/${file.id}/audio`, { headers: { cookie: other } });
  assert.deepEqual(Buffer.from(await back.arrayBuffer()), whole);
  assert.equal((await post(`/api/files/uploads/${id}/done`, other, { name: "piece.mp3" })).status, 404, "finished once");
  assert.equal((await post("/api/files/uploads", other, { name: "notes.txt" })).status, 415);
});

test("an upload that isn't music is refused", async () => {
  const res = await fetch(`${base}/api/files`, {
    method: "POST",
    headers: { cookie: other, "content-type": "application/octet-stream", "x-musikava-file-name": "notes.txt" },
    body: "hello",
  });
  assert.equal(res.status, 415);
});

test("files need a session", async () => {
  assert.equal((await fetch(`${base}/api/files`)).status, 401);
});
