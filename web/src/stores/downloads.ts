import { create } from "zustand";
import { useEffect, useState } from "react";
import { availability, type Availability } from "../lib/availability";
import { useServerFiles } from "./serverFiles";
import { getT } from "../i18n";
import { api, downloads as backend, link } from "../lib/api";
import type { DeviceFile, SavedFile } from "../lib/apiTypes";
import type { AlbumPage, Track } from "../lib/types";
import { albumKey, metaOf, readMissing, setFileEdit, useFileMeta, type FileMetaState } from "./fileMeta";
import { useUi } from "./ui";

const openDownloadSettings = () => useUi.getState().setSettingsOpen(true, "library");
import { toast } from "./ui";

/**
 * Downloads for offline listening, on this device only (the Android and iPhone apps, the desktop app; lib/api's
 * `downloads` is null in a browser).
 *
 * Only what the person asks for is downloaded, and only what they remove is removed: a track added to a playlist
 * later is not fetched on its own, one taken out of it stays downloaded (in Offline > Downloads). The files go to a
 * folder the person picks, in the open, sorted the way a music player expects:
 *
 *   Musikava/<Artist>/<Album>/<NN> - <Title>.m4a      a track of an album
 *   Musikava/<Artist>/Singles/<Title>.m4a             no album known (singles, videos)
 *   Musikava/Playlist/<Name>.m3u8, Download.m3u8      the playlists downloaded, and everything downloaded
 *   Musikava/.musikava/index.json                       what the app downloaded (the rest are the person's own files)
 *
 * Within a size the person sets for this device (Settings > Downloads): past it the app stops and says so.
 *
 * The queue and its progress follow Ernani1234/musike#11 (fvaha): one track at a time, in order.
 */

const SETTINGS_KEY = "musikava:downloads";
const CACHE_KEY = "musikava:downloads-index";
export const DEFAULT_QUOTA_MB = 2048;
/** What a minute of YouTube's audio takes, about: 128 to 160 kb/s. */
const BYTES_PER_SECOND = 17_000;
/** A track of unknown length, as if 4 minutes long. */
const UNKNOWN_SECONDS = 240;
/** Room the phone itself keeps: below this, downloads stop before the storage is full. */
const KEEP_FREE = 64 * 1024 * 1024;
const MB = 1024 * 1024;
/** Tracks played from a file of the person's own: "local:" and the file's uri. Not YouTube, not in the stats. */
export const PERSONAL = "local:";

export interface DownloadSettings {
  /** The folder picked (an Android tree uri), null until one is. */
  tree: string | null;
  folderName: string;
  /** Where in it Musikava's own folders go: "Musikava", or "" when the folder picked is called Musikava. */
  base: string;
  quotaMb: number;
  /**
   * The folder your own music is read from (Offline > Your files): null for the downloads folder itself, or another
   * one picked the same way (the whole SD card's Music, say). Musikava only reads it.
   */
  musicTree: string | null;
  musicName: string;
}

export interface DownloadEntry {
  track: Track;
  path: string;
  uri: string;
  bytes: number;
  mime: string;
  at: number;
  /** The album it's filed under, and its number there when known. */
  album?: { id?: string; title: string; artist: string; n?: number; year?: string };
}

/** A playlist or an album downloaded as a whole: what was in it then. */
export interface OfflineCollection {
  key: string;
  kind: "playlist" | "album";
  id: string;
  name: string;
  artist?: string;
  art?: string;
  ids: string[];
  at: number;
  /** Its tracks whose download was removed: still listed, grey, to download again or take off the list (forget). */
  removed?: Record<string, Track>;
}

interface Index {
  version: 1;
  entries: Record<string, DownloadEntry>;
  collections: Record<string, OfflineCollection>;
}

interface Job {
  track: Track;
  album?: DownloadEntry["album"];
}

interface DownloadsState {
  /** This device can download (the Android and iPhone apps, the desktop app). */
  supported: boolean;
  /** The person picks the folders (false on the iPhone: the app's own folder in the Files app). */
  canPick: boolean;
  settings: DownloadSettings;
  /** The folder is there and can be written to (false: SD card out, access taken back). */
  folderOk: boolean;
  entries: Record<string, DownloadEntry>;
  collections: Record<string, OfflineCollection>;
  /** Audio files in the folder that the app didn't download: the person's own. */
  personal: DeviceFile[];
  /** Read from the folder at least once (until then `personal` is unknown). */
  listed: boolean;
  /** Downloads whose file isn't in the folder any more (deleted with a file manager): shown, not played. */
  missing: ReadonlySet<string>;
  queue: Job[];
  active: { id: string; title: string; bytes: number; total: number } | null;
  /** This run of the queue: done, failed, of how many. */
  run: { done: number; failed: number; total: number };

  init: () => Promise<void>;
  /** Asks for the folder (Android's picker); true once there is one. */
  pickFolder: () => Promise<boolean>;
  /** Asks for the folder of your own music; `same`: back to the downloads folder. */
  pickMusicFolder: (same?: boolean) => Promise<void>;
  /** The folder of your own music can be read (false: SD card out, access taken back). */
  musicOk: boolean;
  setQuota: (mb: number) => void;
  /** Downloads tracks (those not downloaded yet); `collection` records a playlist or album downloaded whole. */
  download: (tracks: Track[], collection?: Omit<OfflineCollection, "ids" | "at" | "key">, album?: { title: string; artist: string }) => Promise<void>;
  remove: (ids: string[]) => Promise<void>;
  /** A playlist or album downloaded whole: its tracks go (those not in another one), and it with them. */
  removeCollection: (key: string) => Promise<void>;
  /** A track whose download was removed, off a downloaded playlist or album for good (see OfflineCollection.removed). */
  forget: (key: string, id: string) => void;
  /** Every download, and the albums and playlists downloaded with them. */
  removeAll: () => Promise<void>;
  cancelAll: () => Promise<void>;
  /** Reads the folder again: the person's own files, and downloads deleted by hand. */
  refresh: () => Promise<void>;
  /** Deletes a file of the person's own from the device (asked twice before, see FileInfoDialog); false: still there. */
  removePersonal: (uri: string) => Promise<boolean>;
}

// ---- Pure helpers (also used by the pages) ---------------------------------------------------------------------

/** A name every file system takes, the SD card's too (MusikavaStoragePlugin.clean does the same). */
export function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  while (s.endsWith(".")) s = s.slice(0, -1).trim();
  if (s.length > 120) s = s.slice(0, 120).trim();
  return s || "_";
}

export const estimateBytes = (track: Track) => (track.duration > 0 ? track.duration : UNKNOWN_SECONDS) * BYTES_PER_SECOND;
export const toMb = (bytes: number) => Math.max(0, Math.round(bytes / MB));
/** Downloaded episodes, newest first: the Podcasts page lists them, apart from the music. */
export const downloadedEpisodes = (entries: Record<string, DownloadEntry>): Track[] =>
  Object.values(entries)
    .filter((e) => e.track.kind === "episode")
    .sort((a, b) => b.at - a.at)
    .map((e) => e.track);

export const usedBytes = (entries: Record<string, DownloadEntry>) => Object.values(entries).reduce((n, e) => n + (e.bytes || 0), 0);
export const isPersonal = (id: string) => id.startsWith(PERSONAL);
export const collectionKey = (kind: OfflineCollection["kind"], id: string) => `${kind}:${id}`;

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * A file of the person's own, as a track the player takes: its tags or the person's edit (stores/fileMeta), else its
 * name and the folder it's in.
 */
export function personalTrack(f: DeviceFile, s: FileMetaState = useFileMeta.getState()): Track {
  const meta = metaOf(f.path, s);
  const dot = f.name.lastIndexOf(".");
  const folder = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
  const artist = meta.artist || folder;
  // The cover picked for its album (Offline > the album > Edit), if any.
  const cover = meta.album ? (s.covers[albumKey(meta.albumArtist || artist, meta.album)] ?? "") : "";
  return {
    id: PERSONAL + f.uri,
    title: meta.title || (dot > 0 ? f.name.slice(0, dot) : f.name),
    artist,
    album: meta.album || undefined,
    duration: 0,
    thumb: cover,
    art: cover,
    kind: "song",
  };
}

/** The person's own files shown (true) or taken out of Musikava with Disable (false; Offline > Disabled). */
export const ownFiles = (files: DeviceFile[], s: FileMetaState, shown = true) => files.filter((f) => !s.hidden[f.path] === shown);

/**
 * The person's own files that say their artist or album (tags or edits), as entries Offline groups with the
 * downloads: their artists and albums show up next to the downloaded ones.
 */
export function personalEntries(files: DeviceFile[], s: FileMetaState): Record<string, DownloadEntry> {
  const out: Record<string, DownloadEntry> = {};
  for (const f of files) {
    const m = metaOf(f.path, s);
    if (!m.artist && !m.album) continue;
    const track = personalTrack(f, s);
    const album = m.album ? { title: m.album, artist: m.albumArtist || track.artist, n: m.n, year: m.year } : undefined;
    out[track.id] = { track, path: f.path, uri: f.uri, bytes: f.size, mime: f.mime, at: f.modified, album };
  }
  return out;
}

/**
 * What the player plays a track from, when it's on this device: a download, or a file of the person's own. Null:
 * stream it as usual.
 */
export function localSource(id: string): string | null {
  if (!backend) return null;
  if (isPersonal(id)) {
    const uri = id.slice(PERSONAL.length);
    // The document's id ends with its path: "primary%3AMusic%2FBand%2FSong.mp3".
    const name = decodeURIComponent(uri.slice(uri.lastIndexOf("/") + 1));
    return backend.playUrl(uri, fileName(name));
  }
  const s = useDownloads.getState();
  const e = s.entries[id];
  // The SD card out, the file deleted by hand: streamed as usual.
  return e && s.folderOk && !s.missing.has(id) ? backend.playUrl(e.uri, fileName(e.path)) : null;
}

/** Whether Offline shows in the navigation: something downloaded here, files of your own in the folder, or on the server. */
export const useHasOffline = () => {
  const here = useDownloads((s) => s.supported && (Object.keys(s.entries).length > 0 || s.personal.length > 0));
  // Files on the server show there too, a browser's only way to them.
  const server = useServerFiles((s) => !!s.files?.length);
  return here || server;
};

/**
 * The device's own network. With it YouTube plays even when the server is out of reach (the phone streams from
 * YouTube itself, as on its own); only the server's files need the server.
 */
export const isOnline = () => navigator.onLine;
/** false: connected to a server that is out of reach right now. */
const serverUp = () => (link ? link.online : true);

/** Whether the server reaches YouTube; undefined where there's no server, or before it has said. */
const useReach = create<{ youtube: boolean | undefined }>(() => ({ youtube: undefined }));
const REACH_EVERY_MS = 60_000;

/** Asked once a minute while the app is in view, and whenever the network or the link to the server comes back. */
function watchReach() {
  const ask = api.reachesYoutube?.bind(api);
  if (!ask) return;
  const check = () => {
    if (document.hidden || !isOnline() || !serverUp()) return;
    // No answer: the server is out of reach, which the link already says; what it said last stays.
    ask().then((youtube) => useReach.setState({ youtube }), () => {});
  };
  check();
  window.setInterval(check, REACH_EVERY_MS);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("online", check);
  link?.subscribe(check);
}
if (typeof window !== "undefined") watchReach();

/** The YouTube tracks kept on the server, which play from it without YouTube. */
const savedOf = (files: { videoId?: string }[] | null) => new Set((files ?? []).flatMap((f) => (f.videoId ? [f.videoId] : [])));

/** useAvailability's answer now, outside a component: the player's queue, "select all". */
export function availableNow(id: string): Availability {
  const d = useDownloads.getState();
  const files = useServerFiles.getState().files;
  return availability(id, {
    online: isOnline(),
    serverUp: serverUp(),
    downloaded: (x) => !!d.entries[x] && d.folderOk && !d.missing.has(x),
    missing: (x) => d.missing.has(x),
    personal: new Set(isPersonal(id) && d.personal.some((f) => PERSONAL + f.uri === id) ? [id] : []),
    server: files ? new Set(files.map((f) => f.id)) : null,
    youtube: useReach.getState().youtube,
    saved: savedOf(files),
  });
}

/** The device's network and, connected to a server, whether it answers: "online" and "up" as one key, to re-render on either. */
function useOnline(): { online: boolean; up: boolean } {
  const read = () => `${isOnline() ? 1 : 0}${serverUp() ? 1 : 0}`;
  const [key, setKey] = useState(read);
  useEffect(() => {
    const now = () => setKey(read());
    const off = link?.subscribe(now);
    window.addEventListener("online", now);
    window.addEventListener("offline", now);
    return () => {
      off?.();
      window.removeEventListener("online", now);
      window.removeEventListener("offline", now);
    };
  }, []);
  return { online: key[0] === "1", up: key[1] === "1" };
}

/** Whether a track in a list plays here and now (lib/availability.ts): a row that can't is grey and doesn't play. */
export function useAvailability(id: string): Availability {
  const { online, up } = useOnline();
  const here = useDownloads((s) => (s.entries[id] && s.folderOk && !s.missing.has(id) ? 1 : s.missing.has(id) ? 2 : 0));
  const own = useDownloads((s) => (isPersonal(id) ? s.personal.some((f) => PERSONAL + f.uri === id) : false));
  const known = useServerFiles((s) => (s.files ? s.files.some((f) => f.id === id) : null));
  const youtube = useReach((s) => s.youtube);
  const saved = useServerFiles((s) => !!s.files?.some((f) => f.videoId === id));
  return availability(id, {
    youtube,
    saved: new Set(saved ? [id] : []),
    online,
    serverUp: up,
    downloaded: () => here === 1,
    missing: () => here === 2,
    personal: new Set(own ? [id] : []),
    server: known === null ? null : new Set(known ? [id] : []),
  });
}

/** Whether a track is downloaded here, for the mark on its row. */
export const useIsDownloaded = (id: string) => useDownloads((s) => !!s.entries[id]);

// ---- Storage -----------------------------------------------------------------------------------------------------

/** The platform's own copy first (the desktop app's pages for this computer and for a server share the folders). */
function storedSettings(): string | null {
  try {
    return backend?.settings?.read() ?? localStorage.getItem(SETTINGS_KEY);
  } catch {
    return null;
  }
}

function readSettings(): DownloadSettings {
  try {
    const s = JSON.parse(storedSettings() ?? "{}") as Partial<DownloadSettings>;
    return {
      tree: typeof s.tree === "string" && s.tree ? s.tree : null,
      folderName: typeof s.folderName === "string" ? s.folderName : "",
      base: typeof s.base === "string" ? s.base : "Musikava",
      quotaMb: typeof s.quotaMb === "number" && s.quotaMb > 0 ? Math.round(s.quotaMb) : DEFAULT_QUOTA_MB,
      musicTree: typeof s.musicTree === "string" && s.musicTree ? s.musicTree : null,
      musicName: typeof s.musicName === "string" ? s.musicName : "",
    };
  } catch {
    return { tree: null, folderName: "", base: "Musikava", quotaMb: DEFAULT_QUOTA_MB, musicTree: null, musicName: "" };
  }
}

function writeSettings(s: DownloadSettings) {
  const json = JSON.stringify(s);
  try {
    backend?.settings?.write(json);
  } catch {
    /* the local copy below still has them */
  }
  try {
    localStorage.setItem(SETTINGS_KEY, json);
  } catch {
    /* kept for this session */
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function parseIndex(text: string | null): Index | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<Index>;
    if (!isRecord(v) || !isRecord(v.entries)) return null;
    const entries: Record<string, DownloadEntry> = {};
    for (const [id, e] of Object.entries(v.entries)) {
      const x = e as Partial<DownloadEntry>;
      if (x && typeof x.uri === "string" && typeof x.path === "string" && isRecord(x.track) && typeof x.track.id === "string") {
        entries[id] = { ...(x as DownloadEntry), track: withoutPlays(x.track as Track), bytes: Number(x.bytes) || 0, at: Number(x.at) || 0 };
      }
    }
    const collections: Record<string, OfflineCollection> = {};
    for (const [k, c] of Object.entries(isRecord(v.collections) ? v.collections : {})) {
      const x = c as Partial<OfflineCollection>;
      if (x && (x.kind === "playlist" || x.kind === "album") && typeof x.id === "string" && Array.isArray(x.ids)) {
        const removed = isRecord(x.removed)
          ? Object.fromEntries(Object.entries(x.removed).filter(([, t]) => isRecord(t) && typeof t.id === "string" && typeof t.title === "string"))
          : undefined;
        collections[k] = { ...(x as OfflineCollection), key: k, name: String(x.name ?? ""), ids: x.ids.filter((i) => typeof i === "string"), removed };
      }
    }
    return { version: 1, entries, collections };
  } catch {
    return null;
  }
}

const indexPath = (s: DownloadSettings) => `${s.base ? `${s.base}/` : ""}.musikava/index.json`;

/** The index on disk. Before 1.0 it was in .musike/: read from there until the next change writes it in .musikava/. */
async function readIndex(b: { readText(tree: string, path: string): Promise<string | null> }, tree: string, s: DownloadSettings) {
  const text = await b.readText(tree, indexPath(s)).catch(() => null);
  return parseIndex(text ?? (await b.readText(tree, `${s.base ? `${s.base}/` : ""}.musike/index.json`).catch(() => null)));
}
const under = (s: DownloadSettings, path: string) => (s.base ? `${s.base}/${path}` : path);

function cacheIndex(index: Index) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(index));
  } catch {
    /* too big for local storage: the folder still has it */
  }
}

// ---- Writing the index and the playlists, after a change (a burst of changes writes once) ----------------------

let writeTimer: ReturnType<typeof setTimeout> | undefined;
let writing: Promise<void> = Promise.resolve();

function scheduleWrite(now = false) {
  clearTimeout(writeTimer);
  if (now) return flush();
  writeTimer = setTimeout(() => void flush(), 1500);
  return writing;
}

function flush(): Promise<void> {
  clearTimeout(writeTimer);
  writing = writing.then(async () => {
    const s = useDownloads.getState();
    const tree = s.settings.tree;
    const index: Index = { version: 1, entries: s.entries, collections: s.collections };
    cacheIndex(index);
    if (!backend || !tree) return;
    try {
      await backend.writeText(tree, indexPath(s.settings), JSON.stringify(index));
      await writePlaylists(tree, s.settings, s.entries, s.collections);
    } catch {
      /* the folder is gone (SD card out): written again with the next change */
    }
  });
  return writing;
}

/** A playlist file: relative paths, so the folder plays in any player, moved anywhere. */
function m3u8(entries: DownloadEntry[], base: string): string {
  const lines = ["#EXTM3U"];
  for (const e of entries) {
    const rel = base && e.path.startsWith(`${base}/`) ? e.path.slice(base.length + 1) : e.path;
    lines.push(`#EXTINF:${Math.round(e.track.duration) || -1},${e.track.artist} - ${e.track.title}`, `../${rel}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Downloads in the order a person would browse them: artist, album, number, title. */
export function inOrder(entries: DownloadEntry[]): DownloadEntry[] {
  const key = (e: DownloadEntry) => [
    (e.album?.artist ?? e.track.artist).toLocaleLowerCase(),
    (e.album?.title ?? "￿").toLocaleLowerCase(),
    String(e.album?.n ?? 999).padStart(3, "0"),
    e.track.title.toLocaleLowerCase(),
  ].join("\u0000");
  return [...entries].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The playlist files written last, so the ones of playlists removed since go too. */
let written = new Set<string>();

async function writePlaylists(tree: string, s: DownloadSettings, entries: Record<string, DownloadEntry>, collections: Record<string, OfflineCollection>) {
  if (!backend) return;
  const dir = under(s, "Playlist");
  const now = new Set<string>();
  const all = inOrder(Object.values(entries));
  await backend.writeText(tree, `${dir}/Download.m3u8`, m3u8(all, s.base));
  now.add("Download.m3u8");
  for (const c of Object.values(collections)) {
    if (c.kind !== "playlist") continue;
    let name = `${cleanName(c.name)}.m3u8`;
    if (now.has(name)) name = `${cleanName(c.name)} (${c.id.slice(0, 6)}).m3u8`;
    now.add(name);
    const tracks = c.ids.map((id) => entries[id]).filter((e): e is DownloadEntry => !!e);
    await backend.writeText(tree, `${dir}/${name}`, m3u8(tracks, s.base));
  }
  for (const old of written) {
    if (!now.has(old)) await backend.remove({ tree, uri: "", path: `${dir}/${old}`, dir: "", keep: "" }).catch(() => {});
  }
  written = now;
}

// ---- Where a track goes -----------------------------------------------------------------------------------------

/** Albums looked up for their tracks' numbers, once per album while the app runs. */
const albums = new Map<string, Promise<AlbumPage | null>>();

function albumOf(id: string): Promise<AlbumPage | null> {
  let p = albums.get(id);
  if (!p) {
    const signal = AbortSignal.timeout(12_000);
    p = api.album(id, signal).catch(() => null);
    albums.set(id, p);
  }
  return p;
}

async function placeOf(job: Job, s: DownloadSettings, taken: Set<string>): Promise<{ dir: string; name: string; album?: DownloadEntry["album"] }> {
  const t = getT();
  const track = job.track;
  let album = job.album;
  if (!album && track.kind === "song" && track.albumId) {
    const page = await albumOf(track.albumId);
    const n = page ? page.tracks.findIndex((x) => x.id === track.id) : -1;
    if (page) album = { id: page.id, title: page.title || track.album || "", artist: page.artist || track.artist, n: n >= 0 ? n + 1 : undefined };
  }
  if (!album && track.kind === "song" && track.album) album = { id: track.albumId, title: track.album, artist: track.artist };
  const artist = cleanName(album?.artist || track.artist || t.downloads.unknownArtist);
  const dir = under(s, album?.title ? `${artist}/${cleanName(album.title)}` : `${artist}/${cleanName(t.downloads.singlesFolder)}`);
  const title = cleanName(track.title);
  let name = album?.n ? `${String(album.n).padStart(2, "0")} - ${title}` : title;
  // Two tracks with the same title in a folder (an "Intro" in Singles): both kept.
  if (taken.has(`${dir}/${name}`.toLocaleLowerCase())) name = `${name} (${track.id})`;
  return { dir, name, album };
}

// ---- The queue -----------------------------------------------------------------------------------------------------

let working = false;
let cancelled = false;

/**
 * Downloads handed to the platform and not done yet (the iPhone's background transfers, which go on with the app in
 * the background or closed), in the order they were handed: the first one is the one shown as downloading.
 */
const handed: { id: string; title: string; name: string; bytes: number; total: number }[] = [];

function showHanded() {
  const first = handed[0];
  useDownloads.setState({ active: first ? { id: first.id, title: first.title, bytes: first.bytes, total: first.total } : null });
}

/** A list's play count ("played 3 times") is the list's, not the track's: never kept with a download. */
const withoutPlays = ({ plays: _plays, ...track }: Track): Track => track;

/** A track downloaded: in the index, out of the missing ones. */
function recordDone(track: Track, saved: SavedFile, album: DownloadEntry["album"], counted = true) {
  const entry: DownloadEntry = { track: withoutPlays(track), ...saved, at: Date.now(), album };
  useDownloads.setState((x) => {
    const missing = new Set(x.missing);
    missing.delete(track.id);
    return {
      entries: { ...x.entries, [track.id]: entry },
      collections: unremoved(x.collections, [track.id]),
      missing,
      run: counted ? { ...x.run, done: x.run.done + 1 } : x.run,
    };
  });
  // Once the index on disk has it, the platform can forget it finished it (see DownloadsBackend.recorded).
  void scheduleWrite().then(() => backend?.recorded?.(track.id));
}

/** A download the platform finished while the page wasn't there to wait for it (the iPhone app closed meanwhile). */
function adoptFinished(saved: SavedFile & { id: string }, meta: string) {
  try {
    const { track, album } = JSON.parse(meta) as { track: Track; album?: DownloadEntry["album"] };
    if (track?.id !== saved.id) throw new Error("not this download");
    recordDone(track, saved, album, false);
  } catch {
    backend?.recorded?.(saved.id);
  }
}

function stopFor(reason: "quota" | "disk" | "folder") {
  const t = getT().downloads;
  const s = useDownloads.getState();
  useDownloads.setState({ queue: [] });
  if (reason === "quota") {
    toast(t.quotaFull(toMb(usedBytes(s.entries)), s.settings.quotaMb), "error", { label: getT().nav.settings, run: openDownloadSettings });
  } else if (reason === "disk") {
    toast(t.diskFull, "error");
  } else {
    toast(t.folderGone, "error", { label: getT().nav.settings, run: openDownloadSettings });
  }
}

async function pump() {
  const b = backend;
  if (working || !b) return;
  working = true;
  cancelled = false;
  const t = getT().downloads;
  let lastTitle = "";
  const progress = () => {
    const { run, queue } = useDownloads.getState();
    return t.notification(run.done + run.failed + 1, run.total || queue.length + 1);
  };
  await b.keepAwake(true, progress());
  const inFlight: Promise<void>[] = [];
  try {
    for (;;) {
      const s = useDownloads.getState();
      const job = s.queue[0];
      const tree = s.settings.tree;
      if (!job || cancelled) break;
      if (!tree) {
        stopFor("folder");
        break;
      }
      useDownloads.setState({ queue: s.queue.slice(1), active: { id: job.track.id, title: job.track.title, bytes: 0, total: 0 } });
      if (s.entries[job.track.id] && !s.missing.has(job.track.id)) continue; // downloaded meanwhile (asked twice)
      void b.keepAwake(true, progress());

      const need = estimateBytes(job.track);
      const pendingBytes = handed.reduce((n, h) => n + (h.total || 0), 0);
      if (usedBytes(s.entries) + pendingBytes + need > s.settings.quotaMb * MB) {
        stopFor("quota");
        break;
      }
      const free = await b.freeBytes(tree, indexPath(s.settings));
      if (free !== null && free < need + KEEP_FREE) {
        stopFor("disk");
        break;
      }

      try {
        // Other downloads' names (not this track's own, fetched again after its file went missing).
        const taken = new Set(
          Object.values(s.entries)
            .filter((e) => e.track.id !== job.track.id)
            .map((e) => e.path.replace(/\.[^./]+$/, "").toLocaleLowerCase()),
        );
        for (const h of handed) taken.add(h.name);
        const where = await placeOf(job, s.settings, taken);
        if (b.handsOver) {
          // Handed over (the iPhone): on to the next one while it downloads, also with the app in the background.
          const source = await b.source(job.track.id, false);
          const entry = { id: job.track.id, title: job.track.title, name: `${where.dir}/${where.name}`.toLocaleLowerCase(), bytes: 0, total: 0 };
          handed.push(entry);
          showHanded();
          const done = b
            .download(
              {
                id: job.track.id,
                tree,
                dir: where.dir,
                name: where.name,
                url: source.url,
                headers: source.headers,
                meta: JSON.stringify({ track: job.track, album: where.album }),
              },
              (bytes, total) => {
                entry.bytes = bytes;
                entry.total = total;
                if (handed[0] === entry) showHanded();
              },
            )
            .then((saved) => {
              recordDone(job.track, saved, where.album);
              lastTitle = job.track.title;
            })
            .catch((e: { code?: string }) => {
              if (e.code === "cancelled") return;
              if (e.code === "no_space") {
                if (useDownloads.getState().queue.length) stopFor("disk");
                return;
              }
              useDownloads.setState((x) => ({ run: { ...x.run, failed: x.run.failed + 1 } }));
            })
            .finally(() => {
              handed.splice(handed.indexOf(entry), 1);
              showHanded();
            });
          inFlight.push(done);
          continue;
        }
        const fetch = async (other: boolean) => {
          const source = await b.source(job.track.id, other);
          return b.download(
            { id: job.track.id, tree, dir: where.dir, name: where.name, url: source.url, headers: source.headers, patient: other },
            (bytes, total) =>
              useDownloads.setState((x) => (x.active?.id === job.track.id ? { active: { ...x.active, bytes, total } } : {})),
          );
        };
        // Too slow from where it came (YouTube trickling to the server's VPN address, say): the other way, once,
        // and then at whatever speed that gets.
        const saved: SavedFile = await fetch(false).catch((e: { code?: string }) => {
          if (e.code !== "slow") throw e;
          return fetch(true);
        });
        recordDone(job.track, saved, where.album);
        lastTitle = job.track.title;
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === "cancelled") break;
        if (code === "no_space") {
          stopFor("disk");
          break;
        }
        useDownloads.setState((x) => ({ run: { ...x.run, failed: x.run.failed + 1 } }));
      }
    }
    // Handed over: done when they all are (or cancelled).
    await Promise.all(inFlight);
  } finally {
    working = false;
    const { run } = useDownloads.getState();
    const rest = cancelled ? [] : useDownloads.getState().queue;
    useDownloads.setState({ active: null, queue: rest, run: { done: 0, failed: 0, total: rest.length } });
    await b.keepAwake(false, "");
    await scheduleWrite(true);
    if (cancelled) toast(t.cancelled);
    else if (run.failed) toast(t.failed(run.failed, run.done), "error");
    else if (run.done === 1) toast(t.doneOne(lastTitle));
    else if (run.done > 1) toast(t.doneMany(run.done));
    // Asked for more while finishing up: on with those.
    if (!cancelled && useDownloads.getState().queue.length) void pump();
  }
}

// ---- The store ---------------------------------------------------------------------------------------------------

const cached = parseIndex((() => {
  try {
    return localStorage.getItem(CACHE_KEY);
  } catch {
    return null;
  }
})());

export const useDownloads = create<DownloadsState>((set, get) => ({
  supported: !!backend,
  canPick: !!backend && backend.folderPicker !== false,
  settings: readSettings(),
  // Until the folder is checked, taken as there: the downloads play from the first track.
  folderOk: !!backend && !!readSettings().tree,
  entries: cached?.entries ?? {},
  collections: cached?.collections ?? {},
  personal: [],
  listed: false,
  missing: new Set(),
  musicOk: true,
  queue: [],
  active: null,
  run: { done: 0, failed: 0, total: 0 },

  init: async () => {
    if (!backend) return;
    // One folder and nothing to pick (the iPhone): there from the start, so your own files show without a download.
    if (backend.folderPicker === false && !get().settings.tree) await get().pickFolder();
    const { settings } = get();
    // Your own files listed a little after the start (a big music folder takes a moment): the Offline tab shows
    // for them too, with nothing downloaded.
    if (settings.tree || settings.musicTree) setTimeout(() => void get().refresh(), 4000);
    if (!settings.tree) return;
    const ok = await backend.canWrite(settings.tree);
    set({ folderOk: ok });
    if (!ok) return;
    const index = await readIndex(backend, settings.tree, settings);
    if (index) {
      set({ entries: index.entries, collections: index.collections });
      cacheIndex(index);
    }
    // Finished by the platform while the page wasn't there (the iPhone app closed during its downloads): added now,
    // after the index on disk, which doesn't have them yet.
    backend.onFinished?.(adoptFinished);
  },

  pickFolder: async () => {
    if (!backend) return false;
    const picked = await backend.pickFolder().catch(() => null);
    if (!picked) return false;
    const base = picked.base ?? (cleanName(picked.name).toLocaleLowerCase() === "musikava" ? "" : "Musikava");
    const settings = { ...get().settings, tree: picked.tree, folderName: picked.name, base };
    writeSettings(settings);
    written = new Set();
    // Another folder: its own downloads (none yet, or those of an earlier install). The old ones stay where they are.
    const index = await readIndex(backend, picked.tree, settings);
    set({ settings, folderOk: true, entries: index?.entries ?? {}, collections: index?.collections ?? {}, personal: [], listed: false, missing: new Set() });
    cacheIndex(index ?? { version: 1, entries: {}, collections: {} });
    void get().refresh();
    return true;
  },

  pickMusicFolder: async (same) => {
    if (!backend) return;
    let musicTree: string | null = null;
    let musicName = "";
    if (!same) {
      const picked = await backend.pickFolder().catch(() => null);
      if (!picked) return;
      if (picked.tree !== get().settings.tree) {
        musicTree = picked.tree;
        musicName = picked.name;
      }
    }
    const settings = { ...get().settings, musicTree, musicName };
    writeSettings(settings);
    set({ settings, personal: [], listed: false, musicOk: true });
    await get().refresh();
  },

  setQuota: (mb) => {
    const settings = { ...get().settings, quotaMb: Math.max(50, Math.min(1_000_000, Math.round(mb))) };
    writeSettings(settings);
    set({ settings });
  },

  download: async (tracks, collection, album) => {
    if (!backend) return;
    const t = getT().downloads;
    let s = get();
    if (!s.settings.tree || !(await backend.canWrite(s.settings.tree))) {
      toast(t.pickFirst);
      if (!(await get().pickFolder())) return;
      s = get();
    }
    if (collection) {
      const key = collectionKey(collection.kind, collection.id);
      const ids = tracks.map((x) => x.id);
      set((x) => ({ collections: { ...x.collections, [key]: { ...collection, key, ids, at: x.collections[key]?.at ?? Date.now() } } }));
      void scheduleWrite();
    }
    const queued = new Set([...s.queue.map((j) => j.track.id), s.active?.id ?? ""]);
    const fresh = tracks.filter((x) => !isPersonal(x.id) && (!s.entries[x.id] || s.missing.has(x.id)) && !queued.has(x.id));
    if (!fresh.length) {
      if (!collection) toast(t.already);
      else toast(t.collectionReady);
      return;
    }
    if (usedBytes(s.entries) + estimateBytes(fresh[0]!) > s.settings.quotaMb * MB) return stopFor("quota");
    const jobs: Job[] = fresh.map((track) => {
      const n = album ? tracks.findIndex((x) => x.id === track.id) + 1 : 0;
      return { track, album: album ? { id: collection?.kind === "album" ? collection.id : track.albumId, title: album.title, artist: album.artist, n: n || undefined } : undefined };
    });
    set((x) => ({ queue: [...x.queue, ...jobs], run: { ...x.run, total: x.run.total + jobs.length } }));
    toast(jobs.length === 1 ? t.startedOne(jobs[0]!.track.title) : t.startedMany(jobs.length));
    void pump();
  },

  remove: async (ids) => {
    const s = get();
    const tree = s.settings.tree;
    const gone = ids.map((id) => s.entries[id]).filter((e): e is DownloadEntry => !!e);
    if (!gone.length) return;
    const entries = { ...s.entries };
    const missing = new Set(s.missing);
    for (const e of gone) {
      delete entries[e.track.id];
      missing.delete(e.track.id);
    }
    // The playlists and albums downloaded keep them, grey (see OfflineCollection.removed).
    const collections = { ...s.collections };
    for (const c of Object.values(s.collections)) {
      const kept = gone.filter((e) => c.ids.includes(e.track.id));
      if (kept.length) collections[c.key] = { ...c, removed: { ...c.removed, ...Object.fromEntries(kept.map((e) => [e.track.id, e.track])) } };
    }
    set({ entries, missing, collections });
    if (backend && tree) {
      for (const e of gone) {
        const dir = e.path.slice(0, e.path.lastIndexOf("/"));
        await backend.remove({ tree, uri: e.uri, path: "", dir, keep: s.settings.base }).catch(() => {});
      }
    }
    await scheduleWrite(true);
    toast(gone.length === 1 ? getT().downloads.removedOne(gone[0]!.track.title) : getT().downloads.removedMany(gone.length));
  },

  forget: (key, id) => {
    const c = get().collections[key];
    if (!c) return;
    const { [id]: _, ...removed } = c.removed ?? {};
    set((x) => ({ collections: { ...x.collections, [key]: { ...c, ids: c.ids.filter((i) => i !== id), removed } } }));
    void scheduleWrite(true);
  },

  removeCollection: async (key) => {
    const s = get();
    const c = s.collections[key];
    if (!c) return;
    const elsewhere = new Set(Object.values(s.collections).filter((x) => x.key !== key).flatMap((x) => x.ids));
    const collections = { ...s.collections };
    delete collections[key];
    set({ collections });
    const ids = c.ids.filter((id) => !elsewhere.has(id) && s.entries[id]);
    if (ids.length) await get().remove(ids);
    else await scheduleWrite(true);
  },

  removeAll: async () => {
    set({ collections: {} });
    const ids = Object.keys(get().entries);
    if (ids.length) await get().remove(ids);
    else await scheduleWrite(true);
  },

  cancelAll: async () => {
    const s = get();
    cancelled = true;
    set({ queue: [] });
    const b = backend;
    if (!b) return;
    if (s.active) await b.cancel(s.active.id).catch(() => {});
    // Handed over and still going (the iPhone): all of them.
    for (const h of handed.slice()) await b.cancel(h.id).catch(() => {});
  },

  refresh: async () => {
    const s = get();
    const { tree, musicTree } = s.settings;
    const b = backend;
    if (!b || (!tree && !musicTree)) return;
    const read = async (t: string): Promise<DeviceFile[] | null> => {
      if (!(await b.canWrite(t))) return null;
      try {
        return await b.list(t);
      } catch {
        return null;
      }
    };
    const files = tree ? await read(tree) : null;
    if (tree) set({ folderOk: files !== null });
    const entries = get().entries;
    const docOf = (uri: string) => uri.slice(uri.indexOf("/document/") + 1);
    let missing = get().missing;
    if (files) {
      const byPath = new Set(files.map((f) => f.path));
      // Downloads not found: kept (removing is the person's call), marked so they stream instead. A listing cut
      // short (a huge folder) tells nothing about what's missing.
      const complete = files.length < 20_000;
      missing = new Set(complete ? Object.values(entries).filter((e) => !byPath.has(e.path)).map((e) => e.track.id) : []);
    }
    // Your own files: those of the music folder (the downloads folder unless another one is picked), less what
    // Musikava downloaded (also when the downloads folder is inside the music folder: the same documents).
    const own = musicTree ? await read(musicTree) : files;
    if (musicTree) set({ musicOk: own !== null });
    const downloaded = new Set(Object.values(entries).map((e) => docOf(e.uri)));
    const playlists = under(s.settings, "Playlist/");
    const personal = (own ?? [])
      .filter((f) => !downloaded.has(docOf(f.uri)) && (musicTree || !f.path.startsWith(playlists)))
      .sort((a, b) => a.path.localeCompare(b.path));
    set({ personal, listed: true, missing });
    // Their tags, read in the background (those not read yet): titles, artists and albums fill in as they come.
    if (own) void readMissing(personal, (f) => b.playUrl(f.uri, f.name));
  },

  removePersonal: async (uri) => {
    const s = get();
    const file = s.personal.find((f) => f.uri === uri);
    const tree = s.settings.musicTree ?? s.settings.tree;
    if (!backend || !file || !tree) return false;
    // Only the file: its folders stay, even empty (they're the person's, not Musikava's).
    await backend.remove({ tree, uri, path: "", dir: "", keep: "" }).catch(() => {});
    // The platforms don't all say when a delete fails: the folder read again tells.
    await get().refresh();
    if (get().personal.some((f) => f.uri === uri)) return false;
    setFileEdit(file.path, null);
    return true;
  },
}));

// ---- The Offline page's groupings ----------------------------------------------------------------------------------

export interface OfflineGroup {
  key: string;
  name: string;
  sub?: string;
  art: string;
  entries: DownloadEntry[];
}

const artOf = (list: DownloadEntry[]) => list.find((e) => e.track.art || e.track.thumb)?.track;

/** The artists with downloads, most downloads first. */
export function artistsOf(entries: Record<string, DownloadEntry>): OfflineGroup[] {
  const by = new Map<string, DownloadEntry[]>();
  for (const e of Object.values(entries)) {
    const name = e.album?.artist || e.track.artist;
    by.set(name, [...(by.get(name) ?? []), e]);
  }
  return [...by.entries()]
    .map(([name, list]) => ({ key: name, name, art: artOf(list)?.thumb ?? "", entries: inOrder(list) }))
    .sort((a, b) => b.entries.length - a.entries.length || a.name.localeCompare(b.name));
}

/** The albums with downloads (a whole album or a few of its tracks), newest first. */
export function albumsOf(entries: Record<string, DownloadEntry>): OfflineGroup[] {
  const by = new Map<string, { name: string; artist: string; year?: string; list: DownloadEntry[] }>();
  for (const e of Object.values(entries)) {
    if (!e.album?.title) continue;
    const key = e.album.id || `${e.album.artist}|${e.album.title}`;
    const g = by.get(key) ?? { name: e.album.title, artist: e.album.artist, list: [] };
    g.year ??= e.album.year;
    g.list.push(e);
    by.set(key, g);
  }
  return [...by.entries()]
    .map(([key, g]) => {
      const cover = artOf(g.list);
      return { key, name: g.name, sub: g.year ? `${g.artist} · ${g.year}` : g.artist, art: cover?.art || cover?.thumb || "", entries: inOrder(g.list) };
    })
    .sort((a, b) => Math.max(...b.entries.map((e) => e.at)) - Math.max(...a.entries.map((e) => e.at)));
}

/** A downloaded playlist's tracks downloaded, in its order. */
/** Downloaded again: no longer listed as removed. */
function unremoved(collections: Record<string, OfflineCollection>, ids: string[]): Record<string, OfflineCollection> {
  let out = collections;
  for (const c of Object.values(collections)) {
    if (!c.removed || !ids.some((id) => id in c.removed!)) continue;
    const removed = Object.fromEntries(Object.entries(c.removed).filter(([id]) => !ids.includes(id)));
    out = { ...out, [c.key]: { ...c, removed } };
  }
  return out;
}

export const playlistEntries = (c: OfflineCollection, entries: Record<string, DownloadEntry>) =>
  c.ids.map((id) => entries[id]).filter((e): e is DownloadEntry => !!e);
