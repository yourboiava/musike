import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openDb } from "../src/db.js";
import { serverFiles } from "../src/serverFiles.js";

const me = { id: 1, name: "ava", admin: true };

/** Waits for the YouTube lookups queued after a scan (they run one at a time, after it). */
async function settle(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

test("a file of one's own without artist or picture gets YouTube's, looked up once; an edit keeps it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "musikava-fill-"));
  const musicDir = path.join(dir, "music");
  mkdirSync(musicDir, { recursive: true });
  writeFileSync(path.join(musicDir, "Some Song.mp3"), Buffer.alloc(512, 0xaa));
  writeFileSync(path.join(musicDir, "Unknown Thing.mp3"), Buffer.alloc(512, 0xaa));
  const asked: string[] = [];
  const files = serverFiles(await openDb(path.join(dir, "musikava.db")), {
    musicDir,
    savedDir: path.join(dir, "saved"),
    dataDir: dir,
    songOf: async (title) => {
      asked.push(title);
      return title === "Some Song" ? { artist: "The Band", thumb: "https://img.example/some.jpg" } : null;
    },
  });

  await files.scan();
  await settle(() => asked.length === 2);
  await settle(() => files.list(me).some((f) => f.thumb));
  const song = files.list(me).find((f) => f.title === "Some Song")!;
  assert.equal(song.artist, "The Band");
  assert.equal(song.thumb, "https://img.example/some.jpg");
  assert.equal(files.list(me).find((f) => f.title === "Unknown Thing")!.thumb, undefined);

  // A rename keeps the picture; the next scan doesn't search again, matched or not.
  files.edit(me, song.id, { title: "Renamed" });
  assert.equal(files.list(me).find((f) => f.id === song.id)!.thumb, "https://img.example/some.jpg");
  await files.scan();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(asked.length, 2);
});

test("the same file sent again by the same person is the one already there, not a copy", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "musikava-again-"));
  const files = serverFiles(await openDb(path.join(dir, "musikava.db")), { musicDir: path.join(dir, "music"), savedDir: path.join(dir, "saved"), dataDir: dir });
  const bytes = Buffer.alloc(700, 0xbb);
  const first = await files.upload(me, "Song.mp3", Readable.from([bytes]));
  files.edit(me, first.id, { title: "Edited" });
  const again = await files.upload(me, "Song.mp3", Readable.from([bytes]));
  assert.equal(again.id, first.id);
  assert.equal(again.title, "Edited");
  // Another file with the same name: a file of its own.
  const bigger = await files.upload(me, "Song.mp3", Readable.from([Buffer.alloc(900, 0xbb)]));
  assert.notEqual(bigger.id, first.id);
  assert.equal(files.list(me).length, 2);
});

test("a music folder found empty (a disk not mounted) keeps its files listed; files gone from a folder that has others are dropped", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "musikava-unmounted-"));
  const musicDir = path.join(dir, "music");
  mkdirSync(musicDir, { recursive: true });
  writeFileSync(path.join(musicDir, "One.mp3"), Buffer.alloc(512, 0xaa));
  writeFileSync(path.join(musicDir, "Two.mp3"), Buffer.alloc(512, 0xaa));
  const files = serverFiles(await openDb(path.join(dir, "musikava.db")), { musicDir, savedDir: path.join(dir, "saved"), dataDir: dir });
  await files.scan();
  const before = files.list(me).map((f) => f.id).sort();
  assert.equal(before.length, 2);

  rmSync(musicDir, { recursive: true, force: true });
  await files.scan();
  assert.deepEqual(files.list(me).map((f) => f.id).sort(), before, "same ids, nothing dropped");

  writeFileSync(path.join(musicDir, "One.mp3"), Buffer.alloc(512, 0xaa));
  await files.scan();
  assert.deepEqual(files.list(me).map((f) => f.title), ["One"]);
});
