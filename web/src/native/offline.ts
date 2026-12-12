import { weekOf } from "../../../server/src/browse";
import { dayOf } from "../../../server/src/dailymix";
import type { LibraryStore } from "../../../server/src/library";
import * as library from "../../../server/src/library";
import { getT } from "../i18n";
import { ApiError, type AuthStatus, type MusikavaApi, type ServerLink } from "../lib/apiTypes";
import { toast } from "../stores/ui";
import { nativeFetch } from "./http";
import { fileStorage } from "./storage";

// Connected to a Musikava server, the app keeps going when the server can't be reached (no network, the VPN down,
// the server restarting). It plays and searches from the phone itself, like the standalone app, with a copy of the
// account's library from the last time the server answered. What changes meanwhile (plays, favorites, saved
// artists and albums, playlists, the Recent list) is applied to that copy and queued; the server is tried again
// every so often, and when it answers the queue is sent, in order, and the copy refreshed. Nothing to switch in
// Settings: the app stays connected to the server and comes back on its own.

/**
 * Just gone (at start, or a drop on the way): the server is tried again a few times in quick succession, since a
 * VPN coming up or a change of network is often over in seconds; then this often (and whenever the network comes
 * back, or the app comes back to the front).
 */
const QUICK_TRIES = 5;
const QUICK_MS = 2000;
const RETRY_MS = 20_000;
/**
 * A server that answers its health check but not the request within this long: that one answer comes from the
 * phone (a page from YouTube can take a while), and the app stays on the server.
 */
const TIMEOUT_MS = 20_000;
const HOME_TIMEOUT_MS = 60_000;
/**
 * What only the server does as it should (genres with its Last.fm key, a genre radio's dozens of YouTube searches,
 * the account's mix of the week, a change): waited for this long at most, while the server answers its health check.
 */
const LONGEST_MS = 3 * 60_000;
/** A request taking longer than this: the server's health is checked, so a network that hangs doesn't hold the app. */
const SLOW_MS = 4000;
/** ...and again this often while the answer is still coming. */
const CHECK_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3000;
/** For the first question at start (the sign-in state): the app waits for it. */
const START_TIMEOUT_MS = 5000;
/** The copy is refreshed at most this often while connected (and after the queue is sent). */
const SNAPSHOT_MS = 10 * 60_000;
const MAX_QUEUED = 2000;

const AUTH_KEY = "musikava:offline-auth";
const QUEUE_KEY = "musikava:offline-queue";
const OWNER_KEY = "musikava:offline-owner";
/** The artists' genres the server gave (Last.fm, with its key): the statistics have them while it's out of reach. */
const TAGS_KEY = "musikava:offline-tags";
const MAX_TAGGED = 2000;
/** Whether the server has a Last.fm key, as it said last time. */
const LASTFM_KEY = "musikava:offline-lastfm";

/** Where the phone's engine keeps a library's settings, picture and mix of the week (native/api.ts phoneApi). */
export interface EngineKeys {
  settings: string;
  image: string;
  mix: string;
  /** The Daily Mixes of the day. */
  daily: string;
  /** Whose mix it is, for the mix's own cache: the phone's own and a server account's are different mixes. */
  who: string;
}

/**
 * The account's settings, picture and mix of the week as the server last gave them: the phone's engine uses these
 * while the server is out of reach, not the phone's own (kept as they are, for when it's on its own again).
 */
export const COPY_KEYS: EngineKeys = {
  settings: "musikava:offline-account-settings",
  image: "musikava:offline-profile-image",
  mix: "musikava:offline-weekly-mix",
  daily: "musikava:offline-daily-mixes",
  who: "copy",
};

/** A change made without the server, to send when it's back. `tries`: times the server failed on it (5xx). */
type Change = { method: Writes; args: unknown[]; localId?: string; tries?: number };

/** A change the server keeps failing on (an error of its own, 5xx) is dropped after this many tries, not to hold the rest back forever. */
const MAX_TRIES = 8;

const WRITES = [
  "addFavorite",
  "addFavorites",
  "removeFavorite",
  "pushHistory",
  "saveArtist",
  "removeArtist",
  "saveAlbum",
  "removeAlbum",
  "saveYtPlaylist",
  "removeYtPlaylist",
  "createPlaylist",
  "renamePlaylist",
  "deletePlaylist",
  "addToPlaylist",
  "removeFromPlaylist",
  "reorderPlaylist",
  "createRadioPlaylist",
  "updateRadioPlaylist",
  "saveRadioPlaylist",
  "pushRecent",
  "removeRecent",
  "clearRecent",
  "removeFromHistory",
  "forget",
  "setProfileSettings",
] as const;
type Writes = (typeof WRITES)[number];

const CATALOG = [
  "search",
  "suggest",
  "radio",
  "genres",
  "moods",
  "home",
  "discoverMore",
  "weeklyMix",
  "dailyMixes",
  "yourArtists",
  "lastfm",
  "genresOfArtists",
  "popularTags",
  "tagArtists",
  "tagSongs",
  "tagAlbums",
  "genreRadio",
  "allGenres",
  "matchGenre",
  "genre",
  "genreArtists",
  "artist",
  "artistVideos",
  "album",
  "searchAlbums",
  "searchArtists",
  "searchPlaylists",
  "ytPlaylist",
  "mix",
  "searchPodcasts",
  "podcast",
  "searchLive",
  "videoFor",
  "lyrics",
  "prepare",
  "loudness",
  "prefetchAudio",
  "warmAudio",
  "system",
  "topPlays",
  "discover",
  "profileImage",
  "playLog",
  "profileSettings",
  // Out of reach: the release's files straight from GitHub, as on the device alone (each with its own link).
  "appUpdates",
] as const;

/** Changes that name a playlist by its id (first argument): one created offline gets the server's id. */
const ON_PLAYLIST = new Set<string>([
  "renamePlaylist",
  "deletePlaylist",
  "addToPlaylist",
  "removeFromPlaylist",
  "reorderPlaylist",
  "updateRadioPlaylist",
  "saveRadioPlaylist",
]);
/** Changes that make a playlist: offline it has the copy's id until the server gives its own. */
const MAKES_PLAYLIST = new Set<string>(["createPlaylist", "createRadioPlaylist"]);

/** The server didn't answer (as opposed to answering "no"): no network, refused, timed out, or a proxy's 502-504. */
export function unreachable(e: unknown): boolean {
  if (e instanceof ApiError) {
    // Not Musikava's answer: the reverse proxy's 502 or 404 while the container restarts, a captive portal...
    if (!e.fromServer) return true;
    return e.status === 0;
  }
  return (e as Error)?.name !== "AbortError";
}

/**
 * Musikava answered, but what it asks for its answer didn't: YouTube, Last.fm, yt-dlp (its 502, 503, 504). The server
 * is there: the app stays on it. The phone may try the same itself (YouTube from the phone's own address), and
 * otherwise the server's words are what is shown (Last.fm wanting Pro, YouTube's bot check), not "out of reach".
 */
function upstream(e: unknown): boolean {
  return e instanceof ApiError && e.fromServer && (e.status === 502 || e.status === 503 || e.status === 504);
}

/** The server's own trouble, worth trying again later rather than dropping the change: an error, too many requests. */
const passing = (e: unknown) => e instanceof ApiError && (e.status >= 500 || e.status === 429 || e.status === 408);

/** The server is there (it answers its health check), only slower than the request waits for. */
class Slow extends Error {}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new ApiError(0, "timeout")), ms))]);
}

const readJson = <T>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};

const writeJson = (key: string, value: unknown) => {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* full: the server's answer just isn't kept for later */
  }
};

/** Genre calls: the server answers them; out of reach, the device asks MusicBrainz and ListenBrainz itself. */
const LASTFM_CALLS = ["popularTags", "tagArtists", "tagSongs", "tagAlbums", "genreRadio"] as const;

interface Options {
  url: string;
  server: MusikavaApi;
  /** The phone's own engine, over a library: the copy of the account's (with the account's settings: COPY_KEYS). */
  phone: (lib: LibraryStore) => MusikavaApi;
}

export function offlineCapable({ url, server, phone }: Options) {
  const t = () => getT().offline;
  const copyStorage = fileStorage("server-copy.json");
  // The copy, swapped for a fresh one whenever it is rewritten from the server.
  let copy = library.jsonLibrary(copyStorage);
  const store = new Proxy({} as LibraryStore, { get: (_, key) => copy[key as keyof LibraryStore] });
  const local = phone(store);

  let online = true;
  /** The server has answered since the app started (a request, or its health check). */
  let answered = false;
  let since: number | null = null;
  /** Tries since the server went away, and whether that has been said (only after the quick tries). */
  let tries = 0;
  let told = false;
  let retryTimer = 0;
  let lastSnapshot = 0;
  let snapshotTimer = 0;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((fn) => fn());

  // ---- The queue -----------------------------------------------------------------------------------------------

  const queued = (): Change[] => readJson<Change[]>(QUEUE_KEY, []);
  const keep = (changes: Change[]) => {
    const text = JSON.stringify(changes.slice(-MAX_QUEUED));
    try {
      localStorage.setItem(QUEUE_KEY, text);
    } catch {
      // Storage full: the device's saved log (lib/logs.ts, the same key) goes rather than a change made offline.
      try {
        localStorage.removeItem("musikava:logs");
        localStorage.setItem(QUEUE_KEY, text);
      } catch {
        console.error("Offline changes not kept: storage full");
      }
    }
    changed();
  };
  const enqueue = (c: Change) => keep([...queued(), c]);

  /** Sends the queue in order; stops (keeping the rest) if the server goes away again. Returns how many went. */
  /** `stuck`: the server is there but failed on a change (an error of its own): sent again a little later. */
  type Flushed = { sent: number; done: boolean; signedOut?: boolean; stuck?: boolean };
  let flushing: Promise<Flushed> | null = null;
  /** Sends the queue in order (one flush at a time); done once it's empty, not when the server went away midway. */
  function flush() {
    return (flushing ??= sendQueue().finally(() => (flushing = null)));
  }

  async function sendQueue(): Promise<Flushed> {
    let sent = 0;
    for (;;) {
      const next = queued()[0];
      if (!next) return { sent, done: true };
      let created: string | null = null;
      try {
        const send = server[next.method] as (...a: unknown[]) => Promise<unknown>;
        const result = await within(send(...next.args), TIMEOUT_MS);
        if (MAKES_PLAYLIST.has(next.method)) created = (result as { id: string }).id;
        sent++;
      } catch (e) {
        // Still gone: the rest waits.
        if (unreachable(e)) return { sent, done: false };
        // Signed out meanwhile (the session ran out): kept until signed in again, not dropped.
        if (e instanceof ApiError && e.status === 401) return { sent, done: false, signedOut: true };
        // The server in trouble (an error of its own, too busy): this one and the rest wait for the next try. A
        // change it fails on every time is dropped in the end, not to hold the others back forever.
        if (passing(e) && (next.tries ?? 0) + 1 < MAX_TRIES) {
          keep([{ ...next, tries: (next.tries ?? 0) + 1 }, ...queued().slice(1)]);
          return { sent, done: false, stuck: true };
        }
        // Refused (a playlist deleted meanwhile on another device...): dropped, the rest goes on.
      }
      // Read again: more may have been queued while this one went. A playlist made offline now has the server's
      // id: the changes after it name that one.
      const rest = queued().slice(1);
      const from = next.localId;
      keep(
        created && from
          ? rest.map((c) => (ON_PLAYLIST.has(c.method) && c.args[0] === from ? { ...c, args: [created, ...c.args.slice(1)] } : c))
          : rest,
      );
    }
  }

  // ---- The copy ------------------------------------------------------------------------------------------------

  /** Rewrites the copy from the server (never over changes still waiting to be sent). */
  async function snapshot() {
    if (queued().length || !online) return;
    try {
      const [lib, plays, recent] = await Promise.all([
        within(server.library(), TIMEOUT_MS),
        within(server.plays(), TIMEOUT_MS),
        within(server.recent(), TIMEOUT_MS),
      ]);
      const { plays: _none, ...rest } = lib as typeof lib & { plays?: unknown };
      // The most recently played, as many as the copy keeps (the server keeps them all).
      const kept = [...plays].sort((a, b) => b.lastPlayed - a.lastPlayed).slice(0, library.PLAYS_LIMIT);
      await copyStorage.write(JSON.stringify({ ...rest, plays: kept, recent }));
      copy = library.jsonLibrary(copyStorage);
      lastSnapshot = Date.now();
    } catch (e) {
      if (unreachable(e)) wentAway();
    }
  }

  const snapshotSoon = () => {
    if (Date.now() - lastSnapshot < SNAPSHOT_MS && lastSnapshot) return;
    window.clearTimeout(snapshotTimer);
    snapshotTimer = window.setTimeout(() => void snapshot(), 3000);
  };

  /** Another account (or none) on this phone than the copy's: the copy and its queue aren't theirs. */
  /** Another account, or signed out: the last one's settings, picture and mix go (the artists' genres stay). */
  function forgetAccount() {
    for (const key of [COPY_KEYS.settings, COPY_KEYS.image, COPY_KEYS.mix, COPY_KEYS.daily]) localStorage.removeItem(key);
  }

  function owner(status: AuthStatus) {
    const who = status.enabled ? String(status.user?.id ?? "") : "open";
    if (!who) return;
    if (localStorage.getItem(OWNER_KEY) !== who) {
      localStorage.setItem(OWNER_KEY, who);
      localStorage.removeItem(QUEUE_KEY);
      forgetAccount();
      void copyStorage.remove().then(() => (copy = library.jsonLibrary(copyStorage)));
      lastSnapshot = 0;
    }
  }

  // ---- Reaching the server -------------------------------------------------------------------------------------

  let checking: Promise<boolean> | null = null;
  /** Does the server answer? (One check at a time, shared by whoever asks meanwhile.) */
  function healthy(): Promise<boolean> {
    return (checking ??= (async () => {
      try {
        const res = await within(nativeFetch(`${url}/api/health`, { headers: { "user-agent": "Musikava Android" } }), HEALTH_TIMEOUT_MS);
        const body = res.ok ? ((await res.json().catch(() => null)) as { ok?: unknown } | null) : null;
        if (body?.ok === true) answered = true;
        return body?.ok === true;
      } catch {
        return false;
      }
    })().finally(() => (checking = null)));
  }

  /**
   * A request that takes long: if the server doesn't answer its health check either, it counts as out of reach
   * now, instead of after the whole timeout (a network that hangs rather than fails, like a VPN going down).
   */
  async function watched<T>(p: Promise<T>, patience: number): Promise<T> {
    let done = false;
    const settled = p.then(
      () => {
        done = true;
        answered = true;
      },
      () => void (done = true),
    );
    const start = Date.now();
    // Until the server has answered once since the app started, its health is checked at once (one check for all the
    // requests at start): a server out of reach at start sends the app to the phone in up to 3 s, not 7.
    let wait = answered ? SLOW_MS : 0;
    for (;;) {
      await Promise.race([settled, sleep(wait)]);
      if (done) return p;
      if (!(await healthy())) throw new ApiError(0, "unreachable");
      if (done) return p;
      // The server is there: only a request that takes longer than this one waits for counts as slow.
      const left = patience - (Date.now() - start);
      if (left <= 0) throw new Slow();
      wait = Math.min(CHECK_MS, left);
    }
  }

  /** The server is gone: the app goes on from the phone at once, and says so if the quick tries don't bring it back. */
  let flushTimer = 0;
  /** With the server there: what's queued (a play it failed on just now, a change it was too busy for) goes a little later. */
  function flushLater() {
    window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => {
      if (!online || !queued().length) return;
      void flush().then((r) => {
        if (r.stuck) flushLater();
        else if (!r.done && !r.signedOut) wentAway();
      });
    }, RETRY_MS);
  }

  function wentAway() {
    if (!online) return;
    online = false;
    since = Date.now();
    tries = 0;
    told = false;
    schedule();
    changed();
  }

  function schedule() {
    window.clearTimeout(retryTimer);
    if (!online) retryTimer = window.setTimeout(() => void retry(), tries < QUICK_TRIES ? QUICK_MS : RETRY_MS);
  }

  /** A try that found no server: after the quick ones, it's said. */
  function stillGone() {
    tries++;
    if (tries >= QUICK_TRIES && !told) {
      told = true;
      toast(t().gone);
    }
    schedule();
    changed();
  }

  let trying: Promise<boolean> | null = null;
  /** Tries the server; back: the queue goes, the copy is refreshed, the app reloads what it shows. */
  /** Asked by a button: the result is said, back or not. */
  let manualTry = false;

  function retry(manual = false): Promise<boolean> {
    if (online) return Promise.resolve(true);
    if (manual) manualTry = true;
    trying ??= (async () => {
      const ok = await healthy();
      if (!ok) {
        stillGone();
        return false;
      }
      // The queue goes first, while the app still writes behind it: the server gets the changes in order.
      const waiting = queued().length;
      const { sent, done, signedOut, stuck } = await flush();
      if (stuck) {
        // The server is there and failing on one change: back online, the queue goes again in a while.
        online = true;
        since = null;
        flushLater();
        changed();
        return true;
      }
      if (signedOut) {
        // The server is there, the session isn't: the app asks to sign in, then the rest goes (authStatus).
        online = true;
        since = null;
        changed();
        return true;
      }
      if (!done) {
        // Gone again midway: what's left waits for the next try.
        stillGone();
        return false;
      }
      online = true;
      since = null;
      // A change that was being written to the copy just now.
      if (queued().length) void flush().then((r) => (r.stuck ? flushLater() : r.done || r.signedOut || wentAway()));
      // Back within the quick tries, with nothing sent: nothing to say (nothing was said either).
      if (waiting) toast(t().backSent(sent));
      else if (told || manualTry) toast(t().back);
      manualTry = false;
      lastSnapshot = 0;
      void snapshot();
      changed();
      return true;
    })().finally(() => (trying = null));
    return trying;
  }

  // Back online, or back to the app (the phone may have changed network meanwhile): try now.
  addEventListener("online", () => void retry());
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void retry());

  // ---- The API ---------------------------------------------------------------------------------------------------

  /**
   * Ask the server; out of reach, ask the phone instead (and note that the server is gone). A server that is there
   * but slow (it answers its health check) is not gone: after `ms`, with `whenSlow` "phone" that one answer comes
   * from the phone; "wait" waits for the server (what the phone can't do the same way), up to LONGEST_MS; "gone"
   * counts it as out of reach (the sign-in state at start, which the app waits for).
   */
  function either<A extends unknown[], R>(
    ask: (...a: A) => Promise<R>,
    instead: (...a: A) => Promise<R>,
    ms = TIMEOUT_MS,
    whenSlow: "phone" | "wait" | "gone" = "phone",
  ) {
    return async (...a: A): Promise<R> => {
      if (online) {
        try {
          return await watched(ask(...a), whenSlow === "wait" ? LONGEST_MS : ms);
        } catch (e) {
          if (e instanceof Slow) {
            if (whenSlow === "phone") return instead(...a);
            if (whenSlow === "wait") throw new ApiError(408, t().slow, undefined, true);
          } else if (upstream(e)) {
            if (whenSlow !== "phone") throw e;
            // The phone tries; failing too, the server's own reason is the one shown.
            return instead(...a).catch(() => Promise.reject(e));
          } else if (!unreachable(e)) throw e;
          wentAway();
        }
      }
      return instead(...a);
    };
  }

  const api: MusikavaApi = { ...server };
  const bind = <K extends keyof MusikavaApi>(k: K) => (server[k] as (...a: unknown[]) => Promise<unknown>).bind(server);

  for (const k of CATALOG) {
    (api as unknown as Record<string, unknown>)[k] = either(bind(k), (local[k] as (...a: unknown[]) => Promise<unknown>).bind(local));
  }
  // Discover's feed can take the server a while the first time (a dozen YouTube Music pages): waited for longer
  // before the phone's own feed stands in (which has only what the phone itself gets from YouTube).
  api.home = either(bind("home"), local.home.bind(local), HOME_TIMEOUT_MS) as MusikavaApi["home"];

  // Genres: the server's while it answers, however long a genre radio takes it. Out of reach: the device asks
  // MusicBrainz and ListenBrainz itself (genresEnabled); an older engine without them says the server is needed.
  const deviceGenres = async () => (await local.lastfm().catch(() => ({ enabled: false }))).enabled;
  for (const k of LASTFM_CALLS) {
    const viaPhone = (local[k] as (...a: unknown[]) => Promise<unknown>).bind(local);
    (api as unknown as Record<string, unknown>)[k] = either(
      bind(k),
      async (...a: unknown[]) => {
        if (!(await deviceGenres())) throw new ApiError(0, t().genresNeedServer);
        return viaPhone(...a);
      },
      TIMEOUT_MS,
      "wait",
    );
  }
  // The artists' genres the server gave are kept: the statistics show them while it's out of reach, with or
  // without a key here (then only the artists it already gave).
  api.genresOfArtists = either(
    async (names: string[]) => {
      const r = await server.genresOfArtists(names);
      const kept = readJson<Record<string, unknown>>(TAGS_KEY, {});
      for (const [name, tags] of Object.entries(r.tags)) {
        delete kept[name];
        kept[name] = tags;
      }
      const order = Object.keys(kept);
      for (const old of order.slice(0, Math.max(0, order.length - MAX_TAGGED))) delete kept[old];
      writeJson(TAGS_KEY, kept);
      return r;
    },
    async (names: string[]) => {
      const kept = readJson<Awaited<ReturnType<MusikavaApi["genresOfArtists"]>>["tags"]>(TAGS_KEY, {});
      const tags: typeof kept = {};
      const missing: string[] = [];
      for (const name of names) {
        if (kept[name]) tags[name] = kept[name];
        else missing.push(name);
      }
      if (!missing.length || !(await deviceGenres())) return { tags, pending: [] };
      const r = await local.genresOfArtists(missing);
      return { tags: { ...tags, ...r.tags }, pending: r.pending };
    },
    TIMEOUT_MS,
    "wait",
  );
  // Genres are on with the server's key; out of reach, if it had one (what it gave is kept) or this device has one.
  api.lastfm = either(
    async () => {
      const s = await server.lastfm();
      writeJson(LASTFM_KEY, s.enabled);
      return s;
    },
    async () => {
      const here = await local.lastfm();
      return { enabled: here.enabled || readJson<boolean>(LASTFM_KEY, false), own: here.own };
    },
  );

  // The account's settings, picture and mix of the week: kept as the server gives them, for the phone's engine to
  // use while the server is out of reach (COPY_KEYS), instead of the phone's own.
  api.profileSettings = either(
    async (signal?: AbortSignal) => {
      const v = await server.profileSettings(signal);
      writeJson(COPY_KEYS.settings, v);
      return v;
    },
    local.profileSettings.bind(local),
  );
  api.profileImage = either(
    async (signal?: AbortSignal) => {
      const image = await server.profileImage(signal);
      writeJson(COPY_KEYS.image, image);
      return image;
    },
    local.profileImage.bind(local),
  );
  api.weeklyMix = either(
    async (signal?: AbortSignal) => {
      const mix = await server.weeklyMix(signal);
      if (mix?.kind === "tracks" && mix.items.length) writeJson(COPY_KEYS.mix, { week: weekOf(), tracks: mix.items });
      return mix;
    },
    local.weeklyMix.bind(local),
    TIMEOUT_MS,
    "wait",
  );
  api.dailyMixes = either(
    async (signal?: AbortSignal) => {
      const mixes = await server.dailyMixes(signal);
      if (mixes.length) writeJson(COPY_KEYS.daily, { day: dayOf(), mixes });
      return mixes;
    },
    local.dailyMixes.bind(local),
    HOME_TIMEOUT_MS,
    "wait",
  );

  // Reads: the server's, which also refresh the copy now and then; offline, the copy's.
  api.library = either(
    async () => {
      const lib = await server.library();
      snapshotSoon();
      return lib;
    },
    () => local.library(),
  );
  api.plays = either(server.plays.bind(server), local.plays.bind(local));
  api.recent = either(server.recent.bind(server), local.recent.bind(local));

  // Changes: to the server; offline, to the copy, and queued.
  for (const k of WRITES) {
    const viaServer =
      k === "setProfileSettings"
        ? async (...a: unknown[]) => {
            const v = await bind(k)(...a);
            writeJson(COPY_KEYS.settings, v);
            return v;
          }
        : bind(k);
    const viaCopy = (local[k] as (...a: unknown[]) => Promise<unknown>).bind(local);
    const offline = async (...asked: unknown[]) => {
      // A play keeps the time it was made: the server logs it then, not when it's sent.
      const args = k === "pushHistory" && asked[1] === undefined ? [asked[0], Date.now()] : asked;
      const result = await viaCopy(...args);
      enqueue({ method: k, args, localId: MAKES_PLAYLIST.has(k) ? (result as { id: string }).id : undefined });
      return result;
    };
    // A change the server is slow with is waited for, not queued as well: it would be made twice.
    const send = either(viaServer, offline, TIMEOUT_MS, "wait");
    (api as unknown as Record<string, unknown>)[k] =
      k === "pushHistory"
        ? // A play is never lost: whatever goes wrong on the server's side (the session ran out, an error), it's kept
          // and sent again later. Only a track the server can't take at all (400) is let go.
          async (track: unknown, at: unknown = Date.now()) => {
            try {
              return await send(track, at);
            } catch (e) {
              if (e instanceof ApiError && e.status === 400) throw e;
              const kept = await offline(track, at);
              if (online) flushLater();
              return kept;
            }
          }
        : send;
  }

  // Signed in or not: offline, as the server said last time.
  const askAuth = either(
    async () => {
      const s = await server.authStatus();
      try {
        localStorage.setItem(AUTH_KEY, JSON.stringify(s));
      } catch {
        /* not critical */
      }
      owner(s);
      // Signed in again with changes still waiting (the session had run out while they were sent).
      if (s.user && online && queued().length) void flush();
      return s;
    },
    async () => readJson<AuthStatus>(AUTH_KEY, { enabled: false, setup: false, user: null }),
    START_TIMEOUT_MS,
    "gone",
  );
  // The app opens at once on what the server said last time, when that let it open (no accounts, or signed in): a
  // server slow or out of reach no longer holds a blank screen for seconds. The server is asked meanwhile; saying
  // otherwise (another user, signed out, a new password wanted, accounts turned on or off), the app starts again on
  // its answer. A sign-in or a new password to set waits for the server, as before.
  api.authStatus = async () => {
    const kept = readJson<AuthStatus | null>(AUTH_KEY, null);
    const opens = !!kept && (!kept.enabled || (!!kept.user && !kept.user.mustChangePassword));
    if (!kept || !opens) return askAuth();
    void askAuth().then(
      (s) => {
        if (s.enabled !== kept.enabled || s.user?.id !== kept.user?.id || !!s.user?.mustChangePassword) location.reload();
      },
      () => {},
    );
    return kept;
  };

  // Signing out: what was kept for this account goes.
  api.logout = async () => {
    await server.logout();
    localStorage.removeItem(AUTH_KEY);
    localStorage.removeItem(QUEUE_KEY);
    localStorage.removeItem(OWNER_KEY);
    forgetAccount();
    await copyStorage.remove();
  };

  // Everything else (accounts, imports, yt-dlp) needs the server: offline it says so.
  const needsServer = ["setup", "login", "changePassword", "users", "createUser", "setUserRole", "resetUserPassword", "deleteUser", "importLibrary", "updateYtdlp", "setProfileImage"] as const;
  for (const k of needsServer) {
    const ask = bind(k);
    (api as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
      if (!online && !(await retry())) throw new ApiError(0, t().needsServer);
      const result = await ask(...a);
      // The account's picture, for when the server is out of reach.
      if (k === "setProfileImage") writeJson(COPY_KEYS.image, result);
      return result;
    };
  }

  /** For a stream that failed or stalled: is the server still there? (If not, the app goes on from the phone.) */
  async function check(): Promise<boolean> {
    if (!online) return false;
    if (await healthy()) return true;
    wentAway();
    return false;
  }

  /** Which track last got a stream: asked again soon after, it failed (a retry), so the server is checked first. */
  let lastStream: { id: string; at: number } | null = null;

  return {
    api,
    /**
     * A stream: the server's, or the phone's own while the server is out of reach. Asked again for the same track
     * soon after (the player retrying a stream that failed or stalled), the server is checked first.
     */
    async streamSource(id: string, viaServer: () => Promise<string>, viaPhone: () => Promise<string>): Promise<string> {
      const again = lastStream?.id === id && Date.now() - lastStream.at < 60_000;
      lastStream = { id, at: Date.now() };
      if (online && again && !(await healthy())) wentAway();
      if (online) {
        try {
          return await watched(viaServer(), TIMEOUT_MS);
        } catch (e) {
          // The server is there, only slow to give this stream, or YouTube refused it to the server: the phone plays
          // this one.
          if (e instanceof Slow || upstream(e)) return viaPhone();
          if (!unreachable(e)) throw e;
          wentAway();
        }
      }
      return viaPhone();
    },
    online: () => online,
    check,
    link: {
      get online() {
        return online;
      },
      get since() {
        return since;
      },
      get pending() {
        return queued().length;
      },
      subscribe(fn: () => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      retry,
      check,
    } satisfies ServerLink,
  };
}
