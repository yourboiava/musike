import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db, Row } from "./db.js";
import { msg } from "./i18n.js";
import { HEAD, hasTags, id3v1, MAX, parseTags, type EmbeddedCover, type FileTags } from "./tags.js";
import { FILE_ID, HttpError, type Track } from "./types.js";

export { FILE_ID };

/**
 * Music files kept on the server, shared by every account (Offline > On the server): the person's own, uploaded from an
 * app or put in MUSIKAVA_MUSIC_DIR by hand, and tracks the server saved from YouTube into MUSIKAVA_SAVED_DIR. The
 * files are never changed: a rename or a cover lives in the database (server_files), as on the devices.
 */

/** The largest upload: a long FLAC fits. */
export const MAX_UPLOAD = 300 * 1024 * 1024;
/** An upload in pieces left unfinished this long is thrown away. */
const PIECES_IDLE_MS = 60 * 60_000;

const MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  // What the server saves from YouTube comes as M4A or WebM (audioCache.ts).
  webm: "audio/webm",
};
/** Folders deep enough for <user>/<artist>/<album>/<disc>, and a bit more. */
const MAX_DEPTH = 8;

export type FileKind = "own" | "saved";

/** What can be changed on a file, kept apart from what its tags say. */
export interface FileEdits {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: string;
  n?: number;
}

/** A file as the apps get it (GET /api/files). */
export interface ServerFile extends FileEdits {
  id: string;
  kind: FileKind;
  title: string;
  artist: string;
  /** The YouTube track a saved file is (it plays under that id, so favourites and plays stay the same). */
  videoId?: string;
  /** A saved file's picture: YouTube's. */
  thumb?: string;
  /** Whether /api/files/:id/cover has a picture. */
  cover: boolean;
  duration: number;
  size: number;
  addedAt: number;
  /** Added by the person asking. */
  mine: boolean;
  /** The account that uploaded or saved it; null for files put in the folder by hand. */
  by: string | null;
  /** The person asking can rename it and change its cover. */
  canEdit: boolean;
}

/** Who asks: with accounts off, the one user, an admin. */
export interface Who {
  id: number;
  admin: boolean;
  /** Their folder for uploads, under the music folder. */
  name: string;
}

interface Saved {
  thumb?: string;
}

interface FileRow {
  id: string;
  kind: FileKind;
  path: string;
  owner: number | null;
  videoId: string | null;
  tags: FileTags & { cover?: EmbeddedCover };
  edits: FileEdits & Saved;
  customCover: boolean;
  duration: number;
  size: number;
  mtime: number;
  addedAt: number;
}

const json = <T>(v: unknown, fallback: T): T => {
  try {
    return typeof v === "string" ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};

function rowOf(r: Row): FileRow {
  return {
    id: String(r.id),
    kind: r.kind === "saved" ? "saved" : "own",
    path: String(r.path),
    owner: r.owner === null ? null : Number(r.owner),
    videoId: r.video_id === null ? null : String(r.video_id),
    tags: json(r.tags, {}),
    edits: json(r.edits, {}),
    customCover: Number(r.custom_cover) === 1,
    duration: Number(r.duration),
    size: Number(r.size),
    mtime: Number(r.mtime),
    addedAt: Number(r.added_at),
  };
}

const extOf = (name: string) => path.extname(name).slice(1).toLowerCase();
export const isMusicName = (name: string) => extOf(name) in MIME && !name.startsWith(".");

/** A folder or file name from a tag or an upload: nothing that walks out of its folder or breaks on Windows. */
export function safeName(s: string, fallback: string): string {
  const clean = s
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 100)
    .trim();
  return clean || fallback;
}

/** Text a person typed for a tag: trimmed, short, or left out. */
function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined;
}

/** A PATCH body as edits: empty strings drop a change (back to the tags). */
export function sanitizeEdits(input: unknown): FileEdits {
  const e = (input ?? {}) as Record<string, unknown>;
  const out: FileEdits = {};
  for (const k of ["title", "artist", "album", "albumArtist"] as const) {
    const v = text(e[k]);
    if (v) out[k] = v;
  }
  const year = typeof e.year === "string" ? /^\d{4}$/.exec(e.year.trim())?.[0] : undefined;
  if (year) out.year = year;
  const n = typeof e.n === "number" ? Math.trunc(e.n) : NaN;
  if (n > 0 && n < 1000) out.n = n;
  return out;
}

/** The tags of a file on disk, and where its picture is. */
export async function readFileTags(file: string, size: number): Promise<FileTags & { cover?: EmbeddedCover }> {
  const fd = await open(file, "r");
  try {
    const read = async (from: number, n: number) => {
      const b = Buffer.alloc(Math.max(0, Math.min(n, size - from)));
      const { bytesRead } = await fd.read(b, 0, b.length, from);
      return new Uint8Array(b.buffer, b.byteOffset, bytesRead);
    };
    let want = Math.min(HEAD, size);
    let found: FileTags & { cover?: EmbeddedCover } = {};
    for (let i = 0; i < 3; i++) {
      const r = parseTags(await read(0, want), size, true);
      if (r && "need" in r) {
        if (r.need > MAX || r.need <= want || r.need > size) break;
        want = r.need;
        continue;
      }
      if (r) found = r;
      break;
    }
    if (hasTags(found) || size <= 128 || extOf(file) !== "mp3") return found;
    return { ...id3v1(await read(size - 128, 128)), ...(found.cover ? { cover: found.cover } : {}) };
  } finally {
    await fd.close();
  }
}

/** A data: URL picture as a person sends it for a cover (the same check as a profile picture). */
const COVER_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export interface FilesOptions {
  musicDir: string;
  savedDir: string;
  /** Where custom covers go: <dataDir>/file-covers. */
  dataDir: string;
  /** A YouTube track's audio on the server's disk (audioCache.ts), fetched first if needed. */
  audioOf?: (videoId: string) => Promise<{ file: string; mime: string } | null>;
  /**
   * The same song on YouTube Music, by its title (and artist, when known): its artist and picture, for files of one's
   * own without them.
   */
  songOf?: (title: string, artist?: string) => Promise<{ artist: string; thumb: string } | null>;
}

/** Shown for a file whose artist is in neither its tags nor YouTube. */
export const NO_ARTIST = "N/A";

export function serverFiles(db: Db, opts: FilesOptions) {
  const roots: Record<FileKind, string> = { own: path.resolve(opts.musicDir), saved: path.resolve(opts.savedDir) };
  const coversDir = path.join(opts.dataDir, "file-covers");

  const q = {
    all: db.prepare("SELECT * FROM server_files"),
    one: db.prepare("SELECT * FROM server_files WHERE id = ?"),
    byVideo: db.prepare("SELECT * FROM server_files WHERE video_id = ? ORDER BY added_at LIMIT 1"),
    byPath: db.prepare("SELECT * FROM server_files WHERE kind = ? AND path = ?"),
    insert: db.prepare(
      `INSERT INTO server_files (id, kind, path, owner, video_id, tags, edits, custom_cover, duration, size, mtime, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ),
    retag: db.prepare("UPDATE server_files SET tags = ?, size = ?, mtime = ? WHERE id = ?"),
    edits: db.prepare("UPDATE server_files SET edits = ? WHERE id = ?"),
    customCover: db.prepare("UPDATE server_files SET custom_cover = ? WHERE id = ?"),
    remove: db.prepare("DELETE FROM server_files WHERE id = ?"),
    userName: db.prepare("SELECT username FROM users WHERE id = ?"),
  };
  const nameOf = (owner: number | null) =>
    owner === null ? null : ((q.userName.get(owner) as { username?: string } | undefined)?.username ?? null);

  /** One change at a time: a scan and an upload never write the same row. */
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const rawId = (id: string) => (FILE_ID.test(id) ? id.slice(4) : null);
  const find = (id: string): FileRow | null => {
    const raw = rawId(id);
    const r = raw ? (q.one.get(raw) as Row | undefined) : undefined;
    return r ? rowOf(r) : null;
  };
  const need = (id: string): FileRow => {
    const f = find(id);
    if (!f) throw new HttpError(404, msg("fileNotFound"));
    return f;
  };

  /**
   * The file of a row on disk, if it is still inside its folder: its real path must be the one asked for, so a link
   * (to a file or a folder) anywhere on the way is refused.
   */
  async function onDisk(f: FileRow): Promise<string | null> {
    const root = await realpath(roots[f.kind]).catch(() => null);
    if (!root) return null;
    const want = path.resolve(root, f.path);
    if (!want.startsWith(root + path.sep)) return null;
    const real = await realpath(want).catch(() => null);
    return real === want ? real : null;
  }

  function publicOf(f: FileRow, me: Who): ServerFile {
    const t = { ...f.tags, ...f.edits };
    const name = path.basename(f.path, path.extname(f.path));
    return {
      id: `srv:${f.id}`,
      kind: f.kind,
      title: t.title || name,
      artist: t.artist || t.albumArtist || NO_ARTIST,
      album: t.album,
      albumArtist: t.albumArtist,
      year: t.year,
      n: t.n,
      ...(f.videoId ? { videoId: f.videoId } : {}),
      ...(f.edits.thumb ? { thumb: f.edits.thumb } : {}),
      cover: f.customCover || !!f.tags.cover,
      duration: f.duration,
      size: f.size,
      addedAt: f.addedAt,
      mine: f.owner === me.id,
      by: nameOf(f.owner),
      canEdit: f.owner === me.id || (me.admin && f.owner === null),
    };
  }

  /** Every music file under a folder, relative to it; links and hidden files left out. */
  async function walk(root: string, rel = "", depth = 0, out: string[] = []): Promise<string[]> {
    if (depth > MAX_DEPTH) return out;
    const entries = await readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isSymbolicLink() || e.name.startsWith(".")) continue;
      const child = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) await walk(root, child, depth + 1, out);
      else if (e.isFile() && isMusicName(e.name)) out.push(child);
    }
    return out;
  }

  /** A row for a file found on disk (put there by hand: no owner). */
  async function add(kind: FileKind, rel: string, owner: number | null, extra: { videoId?: string; edits?: FileEdits & Saved; duration?: number } = {}) {
    const file = path.join(roots[kind], rel);
    const s = await stat(file);
    const tags = await readFileTags(file, s.size).catch(() => ({}));
    const id = randomBytes(12).toString("base64url");
    const videoId = extra.videoId ?? (kind === "saved" ? /\[([A-Za-z0-9_-]{11})\]\.\w+$/.exec(rel)?.[1] : undefined) ?? null;
    q.insert.run(id, kind, rel, owner, videoId, JSON.stringify(tags), JSON.stringify(extra.edits ?? {}), extra.duration ?? 0, s.size, Math.trunc(s.mtimeMs), Date.now());
    const row = rowOf(q.one.get(id) as Row);
    // One YouTube lookup at a time: a folder of hundreds of untagged files doesn't send hundreds of searches at once.
    if (kind === "own") fillLater(row);
    return row;
  }

  let lookups: Promise<void> = Promise.resolve();
  const fillLater = (f: FileRow) => {
    lookups = lookups.then(() => fillFromYouTube(f.id)).catch(() => {});
  };

  const artistIn = (f: FileRow) => f.edits.artist || f.edits.albumArtist || f.tags.artist || f.tags.albumArtist || "";
  /** A file of one's own not looked up yet (`thumb` is set once it is) with no artist or no picture. */
  const wantsFill = (f: FileRow) => f.kind === "own" && f.edits.thumb === undefined && (!artistIn(f) || !(f.tags.cover || f.customCover));

  /**
   * A file of one's own without an artist or a picture: YouTube Music's, from the same song by its title, kept as
   * edits (changeable). Looked up once: no match keeps an empty picture, so the scans don't search again.
   */
  async function fillFromYouTube(id: string) {
    const row = q.one.get(id) as Row | undefined;
    if (!opts.songOf || !row || !wantsFill(rowOf(row))) return;
    const f = rowOf(row);
    const title = f.edits.title || f.tags.title || path.basename(f.path, path.extname(f.path));
    const hit = await opts.songOf(title, artistIn(f) || undefined).catch(() => null);
    await serial(async () => {
      const now = q.one.get(id) as Row | undefined;
      if (!now) return;
      const latest = rowOf(now);
      const artist = !artistIn(latest) && hit?.artist ? { artist: hit.artist } : {};
      q.edits.run(JSON.stringify({ ...latest.edits, ...artist, thumb: latest.edits.thumb || hit?.thumb || "" }), id);
    });
  }

  /** The two folders and the database brought in line: new files added, changed ones read again, gone ones dropped. */
  const scan = () =>
    serial(async () => {
      const known = new Map((q.all.all() as Row[]).map((r) => [`${r.kind}\u0000${r.path}`, rowOf(r)]));
      const empty = new Set<FileKind>();
      for (const kind of ["own", "saved"] as const) {
        await mkdir(roots[kind], { recursive: true }).catch(() => {});
        const found = await walk(roots[kind]);
        if (!found.length) empty.add(kind);
        for (const rel of found) {
          const key = `${kind}\u0000${rel}`;
          const row = known.get(key);
          known.delete(key);
          try {
            if (!row) await add(kind, rel, null);
            else {
              // Files from before the pictures were looked up get theirs too.
              if (wantsFill(row)) fillLater(row);
              const s = await stat(path.join(roots[kind], rel));
              if (s.size !== row.size || Math.trunc(s.mtimeMs) !== row.mtime) {
                const tags = await readFileTags(path.join(roots[kind], rel), s.size).catch(() => ({}));
                q.retag.run(JSON.stringify(tags), s.size, Math.trunc(s.mtimeMs), row.id);
              }
            }
          } catch {
            // Unreadable now (being copied in, say): the next scan tries again.
          }
        }
      }
      for (const gone of known.values()) {
        // A folder found empty while it has files listed is most likely not there (a disk not mounted, a volume
        // missing), not emptied by hand: its files keep their ids, names and covers until it shows files again.
        if (empty.has(gone.kind)) continue;
        q.remove.run(gone.id);
        await rm(path.join(coversDir, `${gone.id}.txt`), { force: true });
      }
    });

  /** A free name in a folder: "name.ext", else "name (2).ext", and so on. */
  async function freeName(dir: string, base: string, ext: string): Promise<string> {
    for (let i = 1; ; i++) {
      const name = i === 1 ? `${base}.${ext}` : `${base} (${i}).${ext}`;
      if (!(await lstat(path.join(dir, name)).catch(() => null))) return name;
    }
  }

  /** Uploads coming in pieces, by id: the part written so far. */
  const pieces = new Map<string, { owner: number; part: string; size: number; at: number; busy: boolean }>();

  const pieceOf = (me: Who, id: string) => {
    const p = pieces.get(id);
    if (!p || p.owner !== me.id) throw new HttpError(404, msg("uploadGone"));
    return p;
  };

  /** Where an upload is written first: <music>/<user>/.incoming/<random>.part. */
  async function newPart(me: Who): Promise<string> {
    const incoming = path.join(roots.own, safeName(me.name, "user"), ".incoming");
    await mkdir(incoming, { recursive: true });
    return path.join(incoming, `${randomBytes(8).toString("hex")}.part`);
  }

  /** `body` written to `part` after the `already` bytes there: the size then, refused past MAX_UPLOAD. */
  async function writePart(part: string, body: Readable, flags: "wx" | "a", already: number): Promise<number> {
    let size = already;
    await pipeline(
      body,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          size += c.length;
          if (size > MAX_UPLOAD) throw new HttpError(413, msg("fileTooBig"));
          yield c;
        }
      },
      createWriteStream(part, { flags }),
    );
    return size;
  }

  /** An upload written: filed by its own tags under <music>/<user>/<artist>/<album>/, and listed. */
  async function place(me: Who, name: string, part: string, size: number): Promise<ServerFile> {
    if (!size) throw new HttpError(400, msg("fileEmpty"));
    const tags = await readFileTags(part, size).catch((): FileTags => ({}));
    const userDir = path.join(roots.own, safeName(me.name, "user"));
    const dir = path.join(userDir, safeName(tags.albumArtist || tags.artist || "", "Unknown artist"), safeName(tags.album ?? "", "Unknown album"));
    await mkdir(dir, { recursive: true });
    const base = safeName(path.basename(name, path.extname(name)), "Track");
    return serial(async () => {
      // The same file sent again by the same person (its info edited since, say): the one already there, not a copy.
      const same = (q.all.all() as Row[])
        .map(rowOf)
        .find(
          (f) =>
            f.kind === "own" &&
            f.owner === me.id &&
            f.size === size &&
            extOf(f.path) === extOf(name) &&
            path.basename(f.path, path.extname(f.path)).replace(/ \(\d+\)$/, "") === base,
        );
      if (same && (await onDisk(same))) return publicOf(same, me);
      const file = path.join(dir, await freeName(dir, base, extOf(name)));
      await rename(part, file);
      return publicOf(await add("own", path.relative(roots.own, file), me.id), me);
    });
  }

  return {
    scan,

    list: (me: Who): ServerFile[] =>
      (q.all.all() as Row[])
        .map((r) => publicOf(rowOf(r), me))
        .sort((a, b) => (a.artist || "").localeCompare(b.artist || "") || (a.album ?? "").localeCompare(b.album ?? "") || (a.n ?? 0) - (b.n ?? 0) || a.title.localeCompare(b.title)),

    /** A file's audio: by its own id, or a YouTube track the server saved. Null when there is none (or it's gone). */
    async audio(id: string): Promise<{ file: string; mime: string } | null> {
      const r = FILE_ID.test(id) ? find(id) : ((r) => (r ? rowOf(r) : null))(q.byVideo.get(id) as Row | undefined);
      const file = r ? await onDisk(r) : null;
      return file ? { file, mime: MIME[extOf(file)] ?? "application/octet-stream" } : null;
    },

    /** Its picture: the one set in the app, else the one inside the file. */
    async cover(id: string): Promise<{ bytes: Buffer; mime: string } | null> {
      const f = find(id);
      if (!f) return null;
      if (f.customCover) {
        const url = await readFile(path.join(coversDir, `${f.id}.txt`), "utf8").catch(() => "");
        const m = /^data:(image\/\w+);base64,(.*)$/s.exec(url);
        if (m) return { bytes: Buffer.from(m[2]!, "base64"), mime: m[1]! };
      }
      const c = f.tags.cover;
      const file = c ? await onDisk(f) : null;
      if (!c || !file) return null;
      const fd = await open(file, "r");
      try {
        const bytes = Buffer.alloc(Math.min(c.len, MAX));
        const { bytesRead } = await fd.read(bytes, 0, bytes.length, c.at);
        return { bytes: bytes.subarray(0, bytesRead), mime: c.mime };
      } finally {
        await fd.close();
      }
    },

    /**
     * An upload: written aside first (refused past MAX_UPLOAD), then put in <music>/<user>/<artist>/<album>/ by its own
     * tags, read here: what the app said about it isn't trusted.
     */
    async upload(me: Who, name: string, body: Readable): Promise<ServerFile> {
      if (!isMusicName(name)) throw new HttpError(415, msg("notMusicFile"));
      const part = await newPart(me);
      try {
        const size = await writePart(part, body, "wx", 0);
        return await place(me, name, part, size);
      } finally {
        await rm(part, { force: true });
      }
    },

    /**
     * The same in pieces, for an app that can't send a big file in one request (the phones): begun, each piece added
     * where the last ended, then finished with the file's name.
     */
    async beginPieces(me: Who, name: string): Promise<{ id: string }> {
      if (!isMusicName(name)) throw new HttpError(415, msg("notMusicFile"));
      for (const [id, p] of pieces) {
        if (Date.now() - p.at < PIECES_IDLE_MS) continue;
        pieces.delete(id);
        await rm(p.part, { force: true });
      }
      const part = await newPart(me);
      await writeFile(part, "", { flag: "wx" });
      const id = randomBytes(12).toString("hex");
      pieces.set(id, { owner: me.id, part, size: 0, at: Date.now(), busy: false });
      return { id };
    },

    /** A piece, at `at` (where the last one ended): the size so far. A piece cut off leaves the file as it was. */
    async addPiece(me: Who, id: string, at: number, body: Readable): Promise<{ size: number }> {
      const p = pieceOf(me, id);
      if (p.busy || at !== p.size) throw new HttpError(409, msg("uploadOutOfStep"));
      p.busy = true;
      try {
        p.size = await writePart(p.part, body, "a", p.size);
        p.at = Date.now();
        return { size: p.size };
      } catch (err) {
        if (err instanceof HttpError && err.status === 413) {
          pieces.delete(id);
          await rm(p.part, { force: true });
        } else await truncate(p.part, p.size).catch(() => {});
        throw err;
      } finally {
        p.busy = false;
      }
    },

    async finishPieces(me: Who, id: string, name: string): Promise<ServerFile> {
      const p = pieceOf(me, id);
      if (p.busy) throw new HttpError(409, msg("uploadOutOfStep"));
      if (!isMusicName(name)) throw new HttpError(415, msg("notMusicFile"));
      pieces.delete(id);
      try {
        return await place(me, name, p.part, p.size);
      } finally {
        await rm(p.part, { force: true });
      }
    },

    edit(me: Who, id: string, edits: FileEdits): ServerFile {
      const f = need(id);
      if (!publicOf(f, me).canEdit) throw new HttpError(403, msg("fileNotYours"));
      // A file keeps its picture from YouTube (and that it was looked up) under any rename.
      q.edits.run(JSON.stringify({ ...edits, ...(f.edits.thumb !== undefined ? { thumb: f.edits.thumb } : {}) }), f.id);
      return publicOf(need(id), me);
    },

    async setCover(me: Who, id: string, image: unknown): Promise<ServerFile> {
      const f = need(id);
      if (!publicOf(f, me).canEdit) throw new HttpError(403, msg("fileNotYours"));
      const file = path.join(coversDir, `${f.id}.txt`);
      if (image === null) {
        await rm(file, { force: true });
        q.customCover.run(0, f.id);
      } else {
        if (typeof image !== "string" || image.length > 700_000 || !COVER_URL.test(image)) throw new HttpError(400, msg("badImage"));
        await mkdir(coversDir, { recursive: true });
        await writeFile(file, image);
        q.customCover.run(1, f.id);
      }
      return publicOf(need(id), me);
    },

    /** Deleted from the server's disk: who added it, or an admin. */
    remove: (me: Who, id: string) =>
      serial(async () => {
        const f = need(id);
        if (f.owner !== me.id && !me.admin) throw new HttpError(403, msg("fileNotYoursDelete"));
        const file = await onDisk(f);
        if (file) await rm(file, { force: true });
        q.remove.run(f.id);
        await rm(path.join(coversDir, `${f.id}.txt`), { force: true });
      }),

    /** A YouTube track kept on the server: its audio fetched (audioCache.ts) and copied into the saved folder. */
    async save(me: Who, track: Track): Promise<ServerFile> {
      const had = q.byVideo.get(track.id) as Row | undefined;
      if (had) return publicOf(rowOf(had), me);
      const audio = opts.audioOf ? await opts.audioOf(track.id) : null;
      if (!audio) throw new HttpError(502, msg("saveFailed"));
      const ext = extOf(audio.file) === "webm" ? "webm" : "m4a";
      const dir = path.join(roots.saved, safeName(track.artist, "Unknown artist"));
      await mkdir(dir, { recursive: true });
      return serial(async () => {
        const again = q.byVideo.get(track.id) as Row | undefined;
        if (again) return publicOf(rowOf(again), me);
        const file = path.join(dir, `${safeName(track.title, "Track").slice(0, 80)} [${track.id}].${ext}`);
        await copyFile(audio.file, file);
        const edits: FileEdits & Saved = { title: track.title, artist: track.artist, ...(track.album ? { album: track.album } : {}), thumb: track.art || track.thumb };
        return publicOf(await add("saved", path.relative(roots.saved, file), me.id, { videoId: track.id, edits, duration: track.duration }), me);
      });
    },
  };
}

export type ServerFiles = ReturnType<typeof serverFiles>;
