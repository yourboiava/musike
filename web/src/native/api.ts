import { Capacitor } from "@capacitor/core";
import { APP_NAME, UPDATE_REPO } from "../lib/brand";
import { App } from "@capacitor/app";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import {
  album as albumPage,
  ALBUM_ID,
  artist as artistPage,
  artistSongs,
  artistVideos,
  ARTIST_ID,
  GENRE_ID,
  genre as genrePage,
  genreArtists,
  genres,
  home,
  isMoreLink,
  mix as mixTracks,
  moods,
  moreSection,
  weeklyMix,
  searchAlbums,
  findArtists,
  searchPlaylists,
  ytPlaylist as ytPlaylistPage,
  YT_PLAYLIST_ID,
} from "../../../server/src/browse";
import { dailyMixes, type DailyMix } from "../../../server/src/dailymix";
import { YOUR_ARTISTS_PLAYS, yourArtistsMix } from "../../../server/src/yourArtists";
import { msg, tr, type MsgKey } from "../../../server/src/i18n";
import * as library from "../../../server/src/library";
import {
  allGenres,
  checkLastfmKey,
  genreAlbumsOf,
  genreArtistsOf,
  genreRadio,
  genreSongsOf,
  genresEnabled,
  lastfmInUse,
  lastfmKeyFromSettings,
  matchGenre,
  popularTags,
  setLastfmKey,
  tagsOfArtists,
  useLastfmShelf,
  youtubeFinder,
} from "../../../server/src/lastfm";
import { liveManifest } from "../../../server/src/directAudio";
import { searchLive } from "../../../server/src/live";
import { lyricsFor } from "../../../server/src/lyrics";
import { podcast, searchPodcasts } from "../../../server/src/podcasts";
import { discover } from "../../../server/src/profile";
import { findVideoFor, radio, search, suggestions } from "../../../server/src/search";
import { HttpError, MIX_ID, VIDEO_ID } from "../../../server/src/types";
import { githubFiles } from "../../../server/src/appReleases";
import { getLang, getT } from "../i18n";
import { ApiError, type CarSettings, type Connection, type DownloadsBackend, type MusikavaApi, type ProfileSettings, type ServerLink, type SystemInfo } from "../lib/apiTypes";
import type { Track } from "../lib/types";
import { desktop } from "../lib/desktop";
import { desktopConnection } from "../lib/desktopConnection";
import { desktopDownloads } from "../lib/desktopDownloads";
import * as web from "../lib/webShare";
import { androidFullscreen, androidIcon } from "./android";
import { androidDownloads } from "./downloads";
import { iosDownloads } from "./iosDownloads";
import { makeConnection, savedConnection, serverBackend } from "./connection";
import { carBridge, carPlayInfo, media, Playback } from "./media";
import { COPY_KEYS, offlineCapable, type EngineKeys } from "./offline";
import { nativeStorage } from "./storage";
import { forgetUrl, resolveAudio } from "./streams";

// The Android backend: the Musikava server's own code (search, genres, artists, albums, library), running on the
// phone instead of behind HTTP. The build swaps lib/api.ts for this module (see vite.config.ts).
// Connected to a Musikava server instead (Settings > Server), every request goes to that server (connection.ts).
export * from "../lib/apiTypes";

const saved = savedConnection();
const server = saved.mode === "server" ? serverBackend(saved.url) : null;

// On the phone the library is one JSON document in the app's storage.
const lib = library.jsonLibrary(nativeStorage);

const fail = (status: number, key: MsgKey) => new ApiError(status, tr(getLang(), msg(key)));

// Genres on the phone on its own: the Last.fm API key set in Settings (a server has its own), and the artists'
// tags kept between launches.
const LASTFM_KEY = "musikava:lastfm-key";
const LASTFM_SHELF = "musikava:lastfm-tags";
const readLocal = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
setLastfmKey(readLocal(LASTFM_KEY));
useLastfmShelf({
  load: () => JSON.parse(readLocal(LASTFM_SHELF) ?? "[]") as [string, { at: number; value: string }][],
  save: (entries) => localStorage.setItem(LASTFM_SHELF, JSON.stringify(entries)),
});

/** The mix of the week, kept in the app's storage: the same all week, through restarts and language changes. */
const mixShelf = (key: string) => ({
  get: async (_who: string, week: string) => {
    const kept = JSON.parse(readLocal(key) ?? "null") as { week?: string; tracks?: Track[] } | null;
    return kept?.week === week && Array.isArray(kept.tracks) ? kept.tracks : null;
  },
  set: async (_who: string, week: string, tracks: Track[]) => localStorage.setItem(key, JSON.stringify({ week, tracks })),
});

/** Where the phone keeps the Daily Mixes of the day (as the server's <data>/mixes/daily-*.json). */
const dailyShelf = (key: string) => ({
  get: async (_who: string, day: string) => {
    const kept = JSON.parse(readLocal(key) ?? "null") as { day?: string; mixes?: DailyMix[] } | null;
    return kept?.day === day && Array.isArray(kept.mixes) ? kept.mixes : null;
  },
  set: async (_who: string, day: string, mixes: DailyMix[]) => localStorage.setItem(key, JSON.stringify({ day, mixes })),
});

/** A genre name as the server's routes take it. */
const tagOf = (v: string) => {
  const tag = v.trim().slice(0, 60);
  if (!tag) throw fail(400, "invalidTag");
  return tag;
};

/** Runs a server function and turns its errors into what the app expects, in the app's language. */
async function call<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  try {
    const result = await fn();
    // The work can't be cancelled midway, but a caller that gave up must not get the result.
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return result;
  } catch (e) {
    if (e instanceof HttpError) throw new ApiError(e.status, tr(getLang(), e.text), e.code);
    if (e instanceof ApiError || (e as Error).name === "AbortError") throw e;
    throw new ApiError(500, (e as Error).message || getT().player.serverDown);
  }
}

const tracks = (list: unknown[]) => list.slice(0, 500).map(library.sanitizeTrack);

async function noAccounts(): Promise<never> {
  throw new ApiError(400, tr(getLang(), msg("accountsOff")));
}

const SYSTEM: SystemInfo = {
  ytdlp: { path: "built-in", version: null, channel: "stable", latest: { stable: null, nightly: null }, updateAvailable: false },
  deno: "built-in",
  ffmpeg: null,
  canInstall: false,
  job: null,
};

/** Where the phone on its own keeps its settings, picture and mix (the copy of a server account has its own: COPY_KEYS). */
const PHONE_KEYS: EngineKeys = {
  settings: "musikava:account-settings",
  image: "musikava:profile-image",
  mix: "musikava:weekly-mix",
  daily: "musikava:daily-mixes",
  who: "phone",
};

/**
 * The phone's own engine (YouTube, from the phone) over a library: the phone's own, or the copy of a server account's.
 * `keys`: where that library's settings, picture and mix of the week are kept, so a server account's never mix with
 * the phone's own.
 */
function phoneApi(lib: library.LibraryStore, keys: EngineKeys = PHONE_KEYS): MusikavaApi {
  const ACCOUNT_SETTINGS = keys.settings;
  const PROFILE_IMAGE = keys.image;
  const shelf = mixShelf(keys.mix);
  const daily = dailyShelf(keys.daily);
  const yours = dailyShelf(`${keys.daily}:artists`);
  return {
  search: (q, type, signal) =>
    call(async () => {
      if (!q.trim()) throw fail(400, "emptyQuery");
      return search(q.trim().slice(0, 200), type, getLang());
    }, signal),
  suggest: (q, signal) => call(() => suggestions(q.trim().slice(0, 100), getLang()).catch(() => []), signal),
  radio: (id) => call(() => radio(id)),
  genres: () => call(() => genres(getLang())),
  moods: () => call(() => moods(getLang())),
  lastfm: async () => ({ enabled: genresEnabled(), own: lastfmKeyFromSettings(), lastfm: lastfmInUse() }),
  setLastfmKey: (key) =>
    call(async () => {
      const k = (key ?? "").trim().slice(0, 100);
      if (k) await checkLastfmKey(k);
      if (k) localStorage.setItem(LASTFM_KEY, k);
      else localStorage.removeItem(LASTFM_KEY);
      setLastfmKey(k || null);
      return { enabled: genresEnabled() };
    }),
  genresOfArtists: (names) =>
    call(() => tagsOfArtists(names.filter((n) => typeof n === "string" && !!n.trim()).map((n) => n.trim().slice(0, 200)))),
  popularTags: () => call(() => popularTags()),
  tagArtists: (tag, signal) => call(() => genreArtistsOf(tagOf(tag), youtubeFinder(getLang())), signal),
  tagSongs: (tag, signal) => call(() => genreSongsOf(tagOf(tag), youtubeFinder(getLang())), signal),
  tagAlbums: (tag, signal) => call(() => genreAlbumsOf(tagOf(tag), youtubeFinder(getLang())), signal),
  genreRadio: (from, to, mode) =>
    call(() => genreRadio(tagOf(from), to ? tagOf(to) : null, youtubeFinder(getLang()), 30, mode === "mix" ? "mix" : "fade")),
  allGenres: () => call(() => allGenres(getLang())),
  matchGenre: (given) =>
    call(async () => {
      if (given.id && !GENRE_ID.test(given.id)) throw fail(400, "invalidGenre");
      return matchGenre(getLang(), { id: given.id ?? undefined, tag: given.tag ? tagOf(given.tag) : undefined });
    }),
  home: (signal) => call(() => home(getLang()), signal),
  discoverMore: (link, signal) =>
    call(async () => {
      if (!isMoreLink(link)) throw fail(400, "invalidMoreLink");
      return moreSection(link, getLang());
    }, signal),
  weeklyMix: (signal) =>
    call(async () => {
      const [l, top] = await Promise.all([lib.getLibraryLite(), lib.topPlays(Date.now() - 28 * 24 * 3600_000, 30)]);
      return weeklyMix(keys.who, { favorites: l.favorites, history: l.history, top: top.map((p) => p.track) }, getLang(), undefined, shelf).catch(
        () => null,
      );
    }, signal),
  dailyMixes: (signal) =>
    call(async () => {
      const [l, top] = await Promise.all([lib.getLibraryLite(), lib.topPlays(Date.now() - 90 * 24 * 3600_000, 120)]);
      return dailyMixes(keys.who, { top: top.map((p) => ({ track: p.track, count: p.count })), favorites: l.favorites, history: l.history }, getLang(), tagsOfArtists, daily).catch(
        () => [],
      );
    }, signal),
  yourArtists: (signal) =>
    call(async () => {
      const [l, plays] = await Promise.all([lib.getLibraryLite(), lib.topPlays(0, YOUR_ARTISTS_PLAYS)]);
      const lang = getLang();
      return yourArtistsMix(keys.who, { plays: plays.map((p) => ({ track: p.track, count: p.count })), artists: l.artists }, (id) => artistSongs(id, lang).then((tracks) => ({ tracks })), yours).catch(
        () => [],
      );
    }, signal),
  genre: (id, signal) =>
    call(async () => {
      if (!GENRE_ID.test(id)) throw fail(400, "invalidGenre");
      return genrePage(id, getLang());
    }, signal),
  genreArtists: (id, offset) => call(() => genreArtists(id, offset, getLang())),
  artistVideos: (id, kind, more, signal) =>
    call(async () => {
      if (!ARTIST_ID.test(id)) throw fail(400, "invalidArtist");
      return artistVideos(id, kind, getLang(), more);
    }, signal),
  artist: (id, signal) =>
    call(async () => {
      if (!ARTIST_ID.test(id)) throw fail(400, "invalidArtist");
      return artistPage(id, getLang());
    }, signal),
  album: (id, signal) =>
    call(async () => {
      if (!ALBUM_ID.test(id)) throw fail(400, "invalidAlbum");
      return albumPage(id, getLang());
    }, signal),
  searchAlbums: (q, signal) => call(() => searchAlbums(q.trim().slice(0, 200), getLang()), signal),
  searchArtists: (q, signal) => call(() => findArtists(q.trim().slice(0, 200), getLang()), signal),
  searchPlaylists: (q, signal) => call(() => searchPlaylists(q.trim().slice(0, 200), getLang()), signal),
  ytPlaylist: (id, signal) =>
    call(async () => {
      if (!YT_PLAYLIST_ID.test(id)) throw fail(400, "invalidYtPlaylist");
      return ytPlaylistPage(id, getLang());
    }, signal),
  mix: (id, signal) =>
    call(async () => {
      if (!MIX_ID.test(id)) throw fail(400, "invalidYtPlaylist");
      return mixTracks(id, getLang());
    }, signal),
  searchPodcasts: (q, more, signal) => call(() => searchPodcasts(q.trim().slice(0, 200), getLang(), more), signal),
  podcast: (id, more, signal) => call(() => podcast(id, getLang(), more), signal),
  searchLive: (q, more, signal) => call(() => searchLive(q.trim().slice(0, 200), getLang(), more), signal),
  videoFor: (t) => call(() => findVideoFor(t.id, t.title, t.artist, t.duration)),
  lyrics: (t, signal) =>
    call(() => lyricsFor({ id: t.id, title: t.title, artist: t.artist, album: t.album, duration: t.duration }), signal),
  prepare: (id, signal) =>
    call(async () => {
      if (!VIDEO_ID.test(id)) throw fail(400, "invalidVideoId");
      const r = await resolveAudio(id);
      return { id, title: r.title, duration: r.duration, hasSdVideo: false };
    }, signal),
  loudness: (id) => call(async () => (VIDEO_ID.test(id) ? ((await resolveAudio(id)).loudnessDb ?? null) : null)),
  // Video needs a server: the phone on its own never asks.
  videoQualities: () => Promise.reject(fail(404, "noSdVideo")),
  prepareVideo: () => Promise.reject(fail(404, "noSdVideo")),
  // The phone keeps no files: the stream is resolved ahead, so it starts without that wait.
  prefetchAudio: (id) =>
    call(async () => {
      if (VIDEO_ID.test(id)) await resolveAudio(id);
    }),
  warmAudio: (id) =>
    call(async () => {
      if (VIDEO_ID.test(id)) await resolveAudio(id);
    }),

  library: () => call(() => lib.getLibraryLite()),
  addFavorite: (t) => call(async () => ({ favorites: await lib.addFavorite(library.sanitizeTrack(t)) })),
  addFavorites: (list) => call(async () => ({ favorites: await lib.addFavorites(tracks(list)) })),
  removeFavorite: (id) => call(async () => ({ favorites: await lib.removeFavorite(id) })),
  pushHistory: (t, at) => call(async () => ({ history: await lib.pushHistory(library.sanitizeTrack(t), at) })),
  plays: (artistId, name, signal) =>
    call(async () => {
      if (artistId === undefined) return lib.allPlays();
      if (!ARTIST_ID.test(artistId)) throw fail(400, "invalidArtist");
      return lib.playsFor(artistId, (name ?? "").slice(0, 300));
    }, signal),
  topPlays: (range, limit = 5, signal) =>
    call(async () => {
      const since = typeof range === "object" ? range.since : range === "all" ? 0 : Date.now() - 91 * 24 * 3600_000;
      return { plays: await lib.topPlays(since, Math.min(Math.max(limit, 1), 100)), first: await lib.firstPlay() };
    }, signal),
  playLog: (since, until, signal) =>
    call(async () => {
      const log = await lib.playLog(since, until);
      const at = new Map(log.tracks.map((t, i) => [t.id, i]));
      return {
        tracks: log.tracks,
        rows: log.rows.flatMap(([id, when, n, restored]): [number, number, number, number][] =>
          at.has(id) ? [[at.get(id)!, when, n, restored]] : [],
        ),
        first: await lib.firstPlay(),
        dated: log.dated,
      };
    }, signal),
  // On the phone on its own: kept in the app's storage, like the rest of its settings.
  profileSettings: async (): Promise<ProfileSettings> => {
    try {
      const v = JSON.parse(localStorage.getItem(ACCOUNT_SETTINGS) ?? "{}") as Partial<ProfileSettings>;
      return {
        accent: v.accent ?? null,
        profilePeriod: v.profilePeriod ?? null,
        greetName: v.greetName ?? null,
        lang: v.lang ?? null,
        savedColors: v.savedColors ?? null,
        fileEdits: v.fileEdits ?? null,
        fileCovers: v.fileCovers ?? null,
        fileHidden: v.fileHidden ?? null,
      };
    } catch {
      return { accent: null, profilePeriod: null, greetName: null };
    }
  },
  setProfileSettings: async (patch) => {
    let v: ProfileSettings = { accent: null, profilePeriod: null };
    try {
      v = { ...v, ...(JSON.parse(localStorage.getItem(ACCOUNT_SETTINGS) ?? "{}") as object), ...patch };
      localStorage.setItem(ACCOUNT_SETTINGS, JSON.stringify(v));
    } catch {
      /* this session only */
    }
    return v;
  },
  // The phone on its own: the release's files, straight from GitHub.
  appUpdates: (signal?: AbortSignal) => githubFiles(UPDATE_REPO, "release", signal),
  appUpdateUrl: async () => {
    throw fail(404, "noAppUpdate");
  },
  // On the phone: kept in the app's storage.
  profileImage: async () => {
    try {
      return localStorage.getItem(PROFILE_IMAGE);
    } catch {
      return null;
    }
  },
  setProfileImage: async (image) => {
    try {
      if (image) localStorage.setItem(PROFILE_IMAGE, image);
      else localStorage.removeItem(PROFILE_IMAGE);
    } catch {
      throw new ApiError(0, getT().profile.imageTooBig);
    }
    return image;
  },
  removeFromHistory: (id) => call(async () => ({ history: await lib.removeFromHistory(id) })),
  forget: (id) => call(async () => ({ history: await lib.forget(id) })),
  // On the phone: the artists' pages from YouTube, from here.
  discover: (signal) =>
    call(async () => discover(await lib.allPlays(), (await lib.getLibraryLite()).artists, (id) => artistPage(id, getLang())), signal),
  saveArtist: (a) => call(async () => ({ artists: await lib.saveArtist(library.sanitizeArtist(a)) })),
  removeArtist: (id) => call(async () => ({ artists: await lib.removeArtist(id) })),
  saveAlbum: (a) => call(async () => ({ albums: await lib.saveAlbum(library.sanitizeAlbum(a)) })),
  removeAlbum: (id) => call(async () => ({ albums: await lib.removeAlbum(id) })),
  saveYtPlaylist: (p) => call(async () => ({ ytPlaylists: await lib.saveYtPlaylist(library.sanitizeYtPlaylist(p)) })),
  removeYtPlaylist: (id) => call(async () => ({ ytPlaylists: await lib.removeYtPlaylist(id) })),
  createPlaylist: (name, list = []) => call(() => lib.createPlaylist(name, tracks(list))),
  renamePlaylist: (id, name) => call(() => lib.renamePlaylist(id, name)),
  deletePlaylist: (id) => call(() => lib.deletePlaylist(id)),
  addToPlaylist: (id, t) => call(() => lib.addToPlaylist(id, Array.isArray(t) ? tracks(t) : library.sanitizeTrack(t))),
  removeFromPlaylist: (id, trackId) => call(() => lib.removeFromPlaylist(id, trackId)),
  reorderPlaylist: (id, ids) => call(() => lib.reorderPlaylist(id, ids)),
  createRadioPlaylist: (name, seed, list) => call(() => lib.createRadioPlaylist(name, seed, tracks(list))),
  updateRadioPlaylist: (id, patch) => call(() => lib.updateRadioPlaylist(id, library.sanitizeRadioPatch(patch))),
  saveRadioPlaylist: (id) => call(() => lib.saveRadioPlaylist(id)),
  recent: (signal) => call(() => lib.recent(), signal),
  pushRecent: (item) => call(async () => lib.pushRecent(library.sanitizeRecent(item))),
  removeRecent: (kind, id) => call(() => lib.removeRecent(kind, id)),
  clearRecent: () => call(() => lib.clearRecent()),
  importLibrary: (backup, mode) =>
    call(async () => {
      const b = (backup ?? {}) as { format?: unknown; version?: unknown; library?: unknown };
      if (b.format !== "musikava-backup") throw fail(400, "notBackup");
      if (typeof b.version !== "number" || b.version > 1) throw fail(400, "newerBackup");
      return lib.importLibrary(b.library, mode);
    }),

  system: async () => SYSTEM,
  updateYtdlp: async () => {
    throw new ApiError(400, "yt-dlp isn't used on this device.");
  },

  // Accounts are a server thing: the phone's own library has none.
  authStatus: async () => ({ enabled: false, setup: false, user: null }),
  setup: noAccounts,
  login: noAccounts,
  logout: noAccounts,
  changePassword: noAccounts,
  users: noAccounts,
  createUser: noAccounts,
  setUserRole: noAccounts,
  resetUserPassword: noAccounts,
  deleteUser: noAccounts,
  // No server here: the device's own log is all there is.
  serverLogs: async () => [],
  };
}

const onThePhone = phoneApi(lib);

/** Connected to a server: the server, or the phone with the account's copy while the server is out of reach. */
const offline = server ? offlineCapable({ url: saved.url, server: server.api, phone: (copy) => phoneApi(copy, COPY_KEYS) }) : null;

export const api: MusikavaApi = offline ? offline.api : onThePhone;

/** Whether the server answers (connected to one), for Settings and to reload when it's back. */
export const link: ServerLink | null = offline?.link ?? null;

// YouTube's own words for its bot check, from any client; the player then stops instead of skipping (see botCheck).
const BOT_CHECK = /confirm you.?re not a bot|sign in to confirm/i;
const phoneStream = (id: string) =>
  resolveAudio(id).then(
    (r) => r.url,
    (e: Error) => {
      throw BOT_CHECK.test(e.message) ? new ApiError(503, tr(getLang(), msg("botCheck")), "bot_check") : e;
    },
  );

/**
 * On the phone, the media element plays YouTube's stream directly: resolved here, no proxy needed. Connected to a
 * server, it plays the server's stream proxy; with the server out of reach, the phone's again (audio only).
 */
export const streamSource = (id: string, kind: "audio" | "video" = "audio", height = 360): Promise<string> =>
  server && offline
    ? offline.streamSource(id, () => server.streamUrl(id, kind, height), () => phoneStream(id))
    : phoneStream(id);

/**
 * A live stream: connected, the server's (one AAC stream through FFmpeg); on its own, or with the server out of reach,
 * YouTube's HLS playlist, which the phones' players play themselves.
 */
export const liveSource = (id: string): Promise<string> =>
  server && offline ? offline.streamSource(id, () => server.streamUrl(id, "live"), () => phoneLive(id)) : phoneLive(id);

const phoneLive = (id: string): Promise<string> =>
  liveManifest(id, LIVE_CLIENTS, getLang()).catch(() => {
    throw new ApiError(404, tr(getLang(), msg("liveUnavailable")));
  });
/** The clients that give a live stream's HLS playlist (tried in 12/2026: VISIONOS and ANDROID do, IOS doesn't). */
const LIVE_CLIENTS = ["VISIONOS", "ANDROID"];

export async function explainStreamError(url: string, error?: MediaError | null): Promise<{ message: string }> {
  // The server's stream: the server says why, if it's still there.
  if (server && offline && (url.startsWith(saved.url) || url.includes("_capacitor_http_interceptor_"))) {
    if (!(await offline.check())) return { message: getT().offline.gone };
    return server.explain(url, error);
  }
  // A file on this device (a download, a file of your own), served by the app itself: nothing to do with YouTube.
  const t = getT();
  if (new URL(url, location.href).origin === location.origin) {
    return { message: `${t.player.fileFailed}${error ? ` (${error.code}${error.message ? `: ${error.message}` : ""})` : ""}` };
  }
  forgetUrl(url);
  return { message: navigator.onLine ? t.player.streamFailed : t.player.offline };
}

/** Where the library and the music come from: this phone, or a Musikava server (Settings > Server). */
// The phone's own library, with its plays' times, copied into an account (Settings > Server).
// In the desktop app's client: Settings > Server is the app's (this computer's library, or a server).
export const connection: Connection = desktop?.connect
  ? desktopConnection(desktop.connect, desktop.localLibrary, api)
  : makeConnection(saved, api, () => library.exportLibrary(lib));

export type { ShareResult } from "../lib/webShare";

/** The phone's share sheet opens without a tap of its own (the desktop app: no share sheet at all). */
export const shareNeedsTap = () => false;

/**
 * A file (Rewind's video, the report) through the phone's share sheet: written to the app's cache in pieces (a video
 * is many megabytes, too much for the bridge in one go), then shared. The desktop app: lib/webShare.ts.
 */
export async function shareFile(blob: Blob, name: string, title: string): Promise<web.ShareResult> {
  if (desktop) return web.shareFile(blob, name, title);
  const PIECE = 3 * 1024 * 1024;
  const base64 = (part: Blob) =>
    new Promise<string>((done, fail) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result).split(",")[1] ?? "");
      reader.onerror = () => fail(reader.error);
      reader.readAsDataURL(part);
    });
  let uri = "";
  for (let at = 0; at < blob.size || at === 0; at += PIECE) {
    const data = await base64(blob.slice(at, at + PIECE));
    if (at === 0) uri = (await Filesystem.writeFile({ path: name, data, directory: Directory.Cache })).uri;
    else await Filesystem.appendFile({ path: name, data, directory: Directory.Cache });
    if (blob.size === 0) break;
  }
  try {
    await Share.share({ title, files: [uri], dialogTitle: title });
    return "shared";
  } catch {
    return "cancelled";
  }
}

/** A picture (the listening report): the phone's share sheet; the desktop app copies it (lib/webShare.ts). */
export async function shareImage(blob: Blob, name: string, title: string): Promise<web.ShareResult> {
  if (desktop) return web.shareImage(blob, name, title);
  return shareFile(blob, name, title);
}

/** Links go out through Android's share sheet (WhatsApp, Telegram, copy...). */
export async function shareLink(title: string, url: string): Promise<"shared" | "copied" | "cancelled"> {
  if (desktop) return web.shareLink(title, url);
  try {
    await Share.share({ title, text: title, url, dialogTitle: title });
    return "shared";
  } catch {
    return "cancelled";
  }
}

/** Backups are shared through Android's share sheet (save to Files, Drive, send to the computer…). */
export async function saveFile(name: string, text: string) {
  if (desktop) return web.saveFile(name, text);
  const { uri } = await Filesystem.writeFile({ path: name, data: text, directory: Directory.Cache, encoding: Encoding.UTF8 });
  await Share.share({ title: name, files: [uri] });
}

// The desktop app's client: the system's media controls come from the page's own media session.
export const systemMedia = desktop ? null : media;

/**
 * On the phone alone there's no video (videos play as audio). Connected to a server, the server streams the video
 * too, as in the browser, while it answers: out of reach, the phone plays on its own, audio only, so the video
 * options go away instead of showing a blank video.
 */
export const capabilities = {
  get video() {
    return !!offline && offline.online();
  },
  /** The server's yt-dlp, as in the browser, while the server answers (the phone alone has none). */
  get engineSettings() {
    return !!offline && offline.online();
  },
  retryOnError: true,
  playLog: !!server,
};

// The iPhone build runs this same code: Android's own plugins (Android Auto, the device's full screen) aren't there.
const onAndroid = Capacitor.getPlatform() === "android";
const onIos = Capacitor.getPlatform() === "ios";

/** The YouTube app's own User-Agent: googlevideo serves the iPhone's links to it (as AVPlayer plays them, MusikavaAudio.swift). */
const IOS_YOUTUBE_UA = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)";

/**
 * Where a track's audio is downloaded from: connected to a server, the server's own stream (its cache, its yt-dlp);
 * on the phone alone, or with the server out of reach, straight from YouTube, the way the phone plays it.
 */
const downloadSource: DownloadsBackend["source"] = async (id, other) => {
  const viaServer = !!server && !!offline?.online();
  // The other way, after the first stayed too slow: the phone's own link instead of the server's (YouTube may
  // be slow with the server's address, behind a VPN say), or the server's instead of the phone's.
  if (viaServer !== !!other && server) {
    try {
      return await server.downloadUrl(id);
    } catch {
      /* the server's link failed: the phone's own below */
    }
  }
  const audio = await resolveAudio(id);
  // googlevideo serves the stream to the client that plays it: the web view on Android (and the desktop app's page),
  // AVPlayer on the iPhone.
  return { url: audio.url, headers: { "User-Agent": onIos ? IOS_YOUTUBE_UA : navigator.userAgent } };
};

/** Downloads for offline listening: in a folder picked on Android, in the app's own folder (Files app) on the iPhone. */
export const downloads: DownloadsBackend | null = onAndroid
  ? androidDownloads(downloadSource)
  : onIos
    ? iosDownloads(downloadSource)
    : desktop?.files?.fetchPiece
      ? desktopDownloads(desktop.files, downloadSource, true)
      : null;

/** Android Auto's lists and searches (native/car.ts), loaded only in the Android app. */
/** Android Auto, and CarPlay on an iPhone (native/car.ts answers both). */
export const startCar: (() => void) | null = carBridge ? () => void import("./car").then((m) => m.startCar()) : null;

/**
 * YouTube links opened with Musikava, or shared to it (MainActivity turns a share into the same link). The App plugin
 * keeps the one the app was started with until this listener asks for it.
 */
export const openedLinks: ((open: (url: string) => void) => () => void) | null = (open) => {
  const sub = App.addListener("appUrlOpen", ({ url }) => open(url));
  return () => void sub.then((s) => s.remove());
};

/** Settings > Android Auto (opening the app from the car) or CarPlay, and the car's log. */
export const car: CarSettings | null = onAndroid
  ? {
      kind: "androidAuto",
      info: () => Playback.carInfo(),
      openSettings: (which) => Playback.openCarSettings({ which }),
      shareLog: async (text) => {
        await Share.share({ title: `${APP_NAME} Android Auto`, text, dialogTitle: `${APP_NAME} Android Auto` }).catch(() => {});
      },
    }
  : onIos && carBridge
    ? {
        kind: "carPlay",
        info: () => carPlayInfo(),
        shareLog: async (text) => {
          await Share.share({ title: `${APP_NAME} CarPlay`, text, dialogTitle: `${APP_NAME} CarPlay` }).catch(() => {});
        },
      }
    : null;

/** The cinema view's full screen: the app hides the system bars and turns the screen itself (native/android.ts). */
export const appFullscreen: ((on: boolean, landscape: boolean) => Promise<void>) | null = androidFullscreen;

/** The launcher icon in a ready-made colour: Android swaps its launcher entry, iOS its alternate icon. */
const iosIcon = (globalThis as { webkit?: { messageHandlers?: { musikavaIcon?: { postMessage(message: unknown): void } } } }).webkit
  ?.messageHandlers?.musikavaIcon;
export const appIcon: ((id: string) => void) | null = onAndroid
  ? androidIcon
  : onIos && iosIcon
    ? (id) => iosIcon.postMessage(id)
    : null;

/** Devices in step: only connected to a Musikava server over https (see native/connection.ts). */
export const syncAddress: (() => Promise<string>) | null = server?.syncAddress ?? null;
