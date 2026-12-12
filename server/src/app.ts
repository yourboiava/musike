import fs, { existsSync } from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import {
  accounts,
  checkPassword,
  checkUsername,
  loginThrottle,
  type PublicUser,
  type Role,
  sameSetupCode,
  SESSION_DAYS,
  setupCode,
} from "./auth.js";
import {
  ALBUM_ID,
  album,
  ARTIST_ID,
  artist,
  artistSongs,
  artistVideos,
  GENRE_ID,
  genre,
  genreArtists,
  genres,
  home,
  isMoreLink,
  moreSection,
  mix,
  moods,
  weeklyMix,
  type MixShelf,
  searchAlbums,
  findArtists,
  searchPlaylists,
  ytPlaylist,
  YT_PLAYLIST_ID,
} from "./browse.js";
import { oneAtATime, writeAtomic } from "./atomicWrite.js";
import { config } from "./config.js";
import { logStream, recentLogs } from "./logBuffer.js";
import {
  allGenres,
  genreAlbumsOf,
  genreArtistsOf,
  genreRadio,
  genreSongsOf,
  genresEnabled,
  lastfmInUse,
  lastfmKeyFromSettings,
  matchGenre,
  popularTags,
  tagsOfArtists,
  useLastfmCache,
  youtubeFinder,
} from "./lastfm.js";
import { dailyMixes, type DailyShelf } from "./dailymix.js";
import { YOUR_ARTISTS_PLAYS, yourArtistsMix } from "./yourArtists.js";
import { DEFAULT_USER } from "./db.js";
import * as library from "./library.js";
import { discover, type Discover } from "./profile.js";
import { findVideoFor, radio, search, suggestions } from "./search.js";
import { passwordGate, sameOriginWrites, securityHeaders } from "./security.js";
import { keepBackups } from "./backups.js";
import { appUpdates, isPlatform, PLATFORMS } from "./appUpdates.js";
import { openServerLibrary } from "./storage.js";
import { proxyStream, serveFile, serveHead } from "./stream.js";
import { syncHub, type LibraryPart } from "./sync.js";
import { FILE_ID, sanitizeEdits, serverFiles, type Who } from "./serverFiles.js";
import { Readable } from "node:stream";
import { langOf, msg, tr } from "./i18n.js";
import { searchLive } from "./live.js";
import { serveLive } from "./liveStream.js";
import { podcast, searchPodcasts } from "./podcasts.js";
import { lyricsFor } from "./lyrics.js";
import { keepChannel, presentJob, startJob, systemInfo, type Channel } from "./system.js";
import { refreshTools, type Tools } from "./tools.js";
import { HttpError, MIX_ID, VIDEO_ID } from "./types.js";
import { cacheAudio, cachedAudio, headOf, warmAudio } from "./audioCache.js";
import { downloadVideo, heightOfFile, loudnessOf, pruneCache, resolveStreams, videoQualities } from "./ytdlp.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Who is signed in (accounts on), or null. */
    user: PublicUser | null;
    sessionId: string | null;
  }
}

const COOKIE = "musikava_session";

function readCookie(header: string | undefined, name: string): string {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

/** The session token: "Authorization: Bearer" (apps), or the cookie (the web app). */
function tokenOf(req: FastifyRequest): string {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  // Before 1.0 the cookie was musike_session: still read, so nobody is signed out by the update.
  return readCookie(req.headers.cookie, COOKIE) || readCookie(req.headers.cookie, "musike_session");
}

/** HttpOnly: page scripts can't read it. SameSite=Lax: other sites can't send it with their requests. */
const sessionCookie = (token: string, secure: boolean, maxAge: number) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

/** Routes that work signed out (health: Docker's check), and the ones left while a new password is due. */
// A file's cover: <img> can't send a session, and the id (random, only listed to those signed in) is the key.
const OPEN = new Set(["/api/health", "/api/auth/status", "/api/auth/login", "/api/auth/setup", "/api/auth/logout", "/api/files/:fid/cover"]);
const WHILE_PASSWORD_DUE = new Set(["/api/auth/status", "/api/auth/password", "/api/auth/logout"]);

/** How long a check of the way to YouTube holds, and how long it may take. */
const REACH_TTL_MS = 60_000;
const REACH_TIMEOUT_MS = 4_000;
let reach: { ok: boolean; at: number } | null = null;
let reaching: Promise<boolean> | null = null;

/**
 * Whether this server reaches YouTube, as last checked; undefined before the first check ends. Never waited for: the
 * health check stays quick (the phones give up on it after 3 s, and a check of YouTube may take 4). Checked again in
 * the background once the answer is a minute old.
 */
function reachesYoutube(): boolean | undefined {
  const fresh = reach && Date.now() - reach.at < REACH_TTL_MS;
  if (!fresh) {
    reaching ??= fetch("https://www.youtube.com/generate_204", { method: "HEAD", signal: AbortSignal.timeout(REACH_TIMEOUT_MS) })
      .then((r) => r.status < 500, () => false)
      .then((ok) => {
        reach = { ok, at: Date.now() };
        return ok;
      })
      .finally(() => (reaching = null));
  }
  return reach?.ok;
}

/** A track the stream route plays: a YouTube one, or a music file on the server ("srv:..."). */
function playableId(params: unknown): string {
  const id = (params as { id?: string }).id ?? "";
  if (!VIDEO_ID.test(id) && !FILE_ID.test(id)) throw new HttpError(400, msg("invalidVideoId"));
  return id;
}

function videoId(params: unknown): string {
  const id = (params as { id?: string }).id ?? "";
  if (!VIDEO_ID.test(id)) throw new HttpError(400, msg("invalidVideoId"));
  return id;
}

/** The video quality asked for: ?h= (lines, e.g. 720), or the older ?q=hd (720); 0 for the ready-made SD stream. */
function heightOf(q: unknown): number {
  const { h, q: legacy } = (q ?? {}) as { h?: string; q?: string };
  const height = Math.trunc(Number(h));
  if (Number.isFinite(height) && height >= 144 && height <= 4320) return height;
  return legacy === "hd" ? 720 : 0;
}

/** Why a request was cut short because its client left: a skip or a closed page, not a failure of the server. */
const CLIENT_GONE = "the client went away";

/** Aborted when the client goes away before its answer is sent. */
function gone(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) controller.abort(new Error(CLIENT_GONE));
  });
  return controller.signal;
}

function query(q: unknown): string {
  const s = typeof q === "string" ? q.trim() : "";
  if (!s) throw new HttpError(400, msg("emptyQuery"));
  return s.slice(0, 200);
}

export interface StartOptions {
  port?: number;
  host?: string;
  /** Try the next ports when the preferred one is taken (the desktop app does this). */
  portFallback?: boolean;
}

export interface RunningServer {
  port: number;
  tools: Tools;
  /** Accounts: off, on, or on and waiting for the first admin to set a password. */
  accounts: "off" | "on" | "setup";
  /** Where the library lives: data/musikava.db, or data/library.json. */
  library: "sqlite" | "json";
  /** While accounts wait for the admin: the code to print, asked when the admin is created. */
  setupCode: string | null;
  close: () => Promise<void>;
}

/** Builds the Musikava HTTP server (API + web app) and starts listening. */

interface AccountSettings {
  accent: string | null;
  profilePeriod: string | null;
  /** The name Home greets you with ("" chosen empty: the account's username); null: never set. */
  greetName: string | null;
  /** The app's language, picked on any device; null: never picked (MUSIKAVA_LANG until then). */
  lang: string | null;
  /** Colours of one's own (Settings > Appearance), #rrggbb; null: never saved on any device. */
  savedColors: string[] | null;
  /** What one wrote for files of one's own (the web app's Edit info), by their path in the music folder. */
  fileEdits: Record<string, FileEdit> | null;
  /** Covers picked for albums of one's own files: small JPEGs as data URLs, by album. */
  fileCovers: Record<string, string> | null;
  /** Files of one's own taken out of the app without deleting them, by path: when (ms). */
  fileHidden: Record<string, number> | null;
}

interface FileEdit {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: string;
  n?: number;
}

const FILE_EDITS_MAX = 5000;
/** The web app makes them 320 px (stores/fileMeta COVER_PX): about 20-40 KB each, 60 of them within the body limit. */
const FILE_COVERS_MAX = 60;
const FILE_COVER_CHARS = 60_000;
const JPEG_DATA_URL = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;

function cleanFileHidden(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const ok = Object.entries(v).filter(([path, at]) => path && path.length <= 500 && Number.isFinite(at) && (at as number) > 0);
  return Object.fromEntries(ok.slice(-FILE_EDITS_MAX));
}

function cleanFileCovers(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const ok = Object.entries(v).filter(
    ([key, url]) => key && key.length <= 500 && typeof url === "string" && url.length <= FILE_COVER_CHARS && JPEG_DATA_URL.test(url),
  );
  return Object.fromEntries(ok.slice(-FILE_COVERS_MAX));
}
const FILE_TEXT_KEYS = ["title", "artist", "album", "albumArtist"] as const;

function cleanFileEdits(v: unknown): Record<string, FileEdit> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, FileEdit> = {};
  for (const [path, raw] of Object.entries(v).slice(0, FILE_EDITS_MAX)) {
    if (!path || path.length > 500 || !raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const e: FileEdit = {};
    for (const k of FILE_TEXT_KEYS) if (typeof r[k] === "string" && r[k]) e[k] = (r[k] as string).slice(0, 200);
    if (typeof r.year === "string" && /^\d{4}$/.test(r.year)) e.year = r.year;
    if (Number.isInteger(r.n) && (r.n as number) > 0 && (r.n as number) < 1000) e.n = r.n as number;
    if (Object.keys(e).length) out[path] = e;
  }
  return out;
}

const SAVED_COLORS_MAX = 12;
const PROFILE_PERIODS = new Set(["7d", "1m", "3m", "12m", "all"]);

/** Only what's known, well formed: a #rrggbb colour, one of the profile's periods. */
function cleanSettings(v: Record<string, unknown>): AccountSettings {
  return {
    // A colour, or the rainbow (the default accent).
    accent: typeof v.accent === "string" && (v.accent === "rainbow" || /^#[0-9a-f]{6}$/i.test(v.accent)) ? v.accent.toLowerCase() : null,
    profilePeriod: typeof v.profilePeriod === "string" && PROFILE_PERIODS.has(v.profilePeriod) ? v.profilePeriod : null,
    greetName: typeof v.greetName === "string" ? v.greetName.replace(/\s+/g, " ").trim().slice(0, GREET_NAME_MAX) : null,
    lang: typeof v.lang === "string" && APP_LANGS.has(v.lang) ? v.lang : null,
    savedColors: Array.isArray(v.savedColors)
      ? [...new Set(v.savedColors.filter((c): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)).map((c) => c.toLowerCase()))].slice(0, SAVED_COLORS_MAX)
      : null,
    fileEdits: cleanFileEdits(v.fileEdits),
    fileCovers: cleanFileCovers(v.fileCovers),
    fileHidden: cleanFileHidden(v.fileHidden),
  };
}

const GREET_NAME_MAX = 40;
const APP_LANGS = new Set(["en", "pt-BR", "it", "vi", "de", "fr", "es"]);

/** The profile's "most played lately". */
const PROFILE_RANGE_MS = 91 * 24 * 3600_000;
/** How long the profile's suggestions are kept before they're worked out again. */
const DISCOVER_MS = 24 * 3600_000;

/** The device a request comes from (sync.ts's id for it), as the web app says in a header. */
function deviceOf(req: FastifyRequest): string | undefined {
  const v = req.headers["x-musikava-device"] ?? req.headers["x-musike-device"]; // x-musike-*: apps from before 1.0
  return typeof v === "string" && /^[\w-]{1,64}$/.test(v) ? v : undefined;
}

/** Which part of the library a route that changes something changes (the history route says so itself). */
function libraryParts(route: string): LibraryPart[] {
  if (route === "/api/library/import") return ["library", "recent"];
  if (route.startsWith("/api/recent")) return ["recent"];
  if (route === "/api/history/:id") return ["library"];
  if (route === "/api/profile/settings") return ["settings"];
  if (route === "/api/plays/:id") return ["library", "recent"];
  if (/^\/api\/(favorites|playlists|library\/)/.test(route)) return ["library"];
  return [];
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const store = await openServerLibrary();
  useLastfmCache(store.db ?? null);
  if (config.auth && !store.db) {
    store.close();
    throw new Error("MUSIKAVA_AUTH=on needs the library in SQLite (Node 22.13 or later, and not MUSIKAVA_LIBRARY=json).");
  }
  const users = config.auth && store.db ? accounts(store.db) : null;
  users?.pruneSessions();
  const code = users?.needsSetup() ? setupCode() : null;
  /** Devices of one account playing in step (see sync.ts). */
  const sync = syncHub({
    sessionAlive: users ? (id) => users.sessionAlive(id) : undefined,
    userName: users ? (id) => users.user(id)?.username ?? null : undefined,
  });
  const throttle = loginThrottle();
  const checkingPassword = passwordGate();
  /** Each signed-in user's own library; the one library when accounts are off. */
  const libOf = (req: FastifyRequest) => (req.user ? store.forUser(req.user.id) : store.library);
  /** Music files on the server (serverFiles.ts): only with both folders set and the library in SQLite. */
  const files =
    config.musicDir && config.savedDir && store.db
      ? serverFiles(store.db, {
          musicDir: config.musicDir,
          savedDir: config.savedDir,
          dataDir: config.dataDir,
          audioOf: async (id) => {
            await cacheAudio(id);
            return cachedAudio(id);
          },
          songOf: async (title, artist) => {
            // Only a song with the same title (letters and digits compared), and by the same artist when the file says
            // one: a loose match would put a stranger's name or picture on it.
            const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
            const want = plain(title);
            const by = plain(artist ?? "");
            if (!want) return null;
            const hit = (await search(artist ? `${title} ${artist}` : title, "song")).find(
              (x) => plain(x.title) === want && (!by || (!!plain(x.artist) && (plain(x.artist).includes(by) || by.includes(plain(x.artist))))),
            );
            return hit ? { artist: hit.artist, thumb: hit.art || hit.thumb } : null;
          },
        })
      : null;
  // Files put in the folders by hand show up at start and every quarter of an hour.
  const scanFiles = () => files?.scan().catch((err) => console.error("Music folders not read:", err));
  void scanFiles();
  const keepScanning = files ? setInterval(scanFiles, 15 * 60_000) : null;
  keepScanning?.unref();

  const found = await refreshTools();
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn", stream: logStream }, trustProxy: config.trustProxy });
  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);
  securityHeaders(app, config.webDist);
  sameOriginWrites(app);

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number };
    const status = e instanceof HttpError ? e.status : e.statusCode ?? 500;
    if (e.message === CLIENT_GONE) app.log.debug(CLIENT_GONE);
    else if (status >= 500) app.log.error(e);
    // Musikava's own errors are translated into the language the app asked for.
    const error = e instanceof HttpError ? tr(langOf(req), e.text) : e.message;
    if (!reply.sent) reply.code(status).send({ error, code: e instanceof HttpError ? e.code : undefined });
  });

  // Accounts (MUSIKAVA_AUTH=on): every API route needs a session, except OPEN. The web app's files are public:
  // it shows the sign-in screen itself.
  if (users) {
    app.addHook("onRequest", async (req) => {
      // The route the router matched, not the raw URL: the router decodes %xx, so "/%61pi/..." reaches "/api/..." too.
      // No route matched: nothing runs but the not-found answer.
      const path = req.routeOptions.url;
      if (!path?.startsWith("/api/")) return;
      // Stream URLs carry their own token, signed for that track ("id/kind": apps' media elements can't send a header).
      // So do the apps' update files ("app/<platform>"), opened in the system's browser, which has no session.
      const appFile = path.startsWith("/api/app/file/");
      const link = path.startsWith("/api/stream/") || appFile ? (req.query as { st?: unknown }).st : undefined;
      const params = req.params as { id?: string; platform?: string };
      const track = appFile ? `app/${params.platform}` : `${params.id}/${path.slice(path.lastIndexOf("/") + 1)}`;
      const s = typeof link === "string" ? users.streamSession(link, track) : users.session(tokenOf(req));
      if (s) {
        req.user = s.user;
        req.sessionId = s.id;
      }
      if (OPEN.has(path)) return;
      if (!s) throw new HttpError(401, msg("notSignedIn"), "auth_required");
      if (s.user.mustChangePassword && !WHILE_PASSWORD_DUE.has(path)) {
        throw new HttpError(403, msg("passwordChangeRequired"), "password_change_required");
      }
    });
  }
  const enabled = () => {
    if (!users) throw new HttpError(404, msg("accountsOff"));
    return users;
  };
  const admin = (req: FastifyRequest): PublicUser => {
    enabled();
    if (req.user?.role !== "admin") throw new HttpError(403, msg("adminOnly"));
    return req.user;
  };
  const role = (v: unknown): Role => (v === "admin" ? "admin" : "user");
  const otherUser = (req: FastifyRequest): number => {
    const me = admin(req);
    const id = Number((req.params as { uid?: string }).uid);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(404, msg("userNotFound"));
    if (id === me.id) throw new HttpError(400, msg("notYourself"));
    enabled().guardOwner(id);
    return id;
  };
  const signIn = (req: FastifyRequest, reply: FastifyReply, user: PublicUser, client: "web" | "app") => {
    const token = enabled().startSession(user.id, client, String(req.headers["user-agent"] ?? ""));
    if (client === "app") return { user, token };
    reply.header("set-cookie", sessionCookie(token, req.protocol === "https", SESSION_DAYS * 86_400));
    return { user };
  };

  // youtube: whether the server itself reaches YouTube (up, but its internet or VPN down: only its files play).
  app.get("/api/health", async () => ({ ok: true, youtube: reachesYoutube() }));

  // `lang`: MUSIKAVA_LANG, for the phone connecting (the web app served here reads it from the page).
  app.get("/api/auth/status", async (req) =>
    users
      ? { enabled: true, setup: users.needsSetup(), user: req.user, lang: config.appLang }
      : { enabled: false, setup: false, user: null, lang: config.appLang },
  );

  /** First visit: the admin chooses a username and a password. Works once, while nobody has a password. */
  app.post("/api/auth/setup", async (req, reply) => {
    const accounts = enabled();
    // Checked before hashing anything: once set up, this costs nothing to ask.
    if (!accounts.needsSetup()) throw new HttpError(409, msg("setupDone"));
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown; code?: unknown };
    // The code from the server's log: guessing it is throttled like a password.
    const keys = [`setup:${req.ip}`];
    const wait = throttle.wait(keys);
    if (wait) throw new HttpError(429, msg("tooManyAttempts", { seconds: wait }));
    if (!code || !sameSetupCode(body.code, code)) {
      throttle.fail(keys);
      app.log.warn({ event: "setup_code_wrong", ip: req.ip }, "wrong setup code");
      throw new HttpError(403, msg("setupCodeWrong"));
    }
    throttle.succeed(keys);
    const username = checkUsername(body.username ?? "admin");
    const password = checkPassword(body.password);
    const user = await checkingPassword(() => accounts.setup(username, password));
    app.log.warn({ event: "setup", user: user.username, ip: req.ip }, "admin account set up");
    return signIn(req, reply, user, "web");
  });

  /** `client: "app"` returns the token (for "Authorization: Bearer") instead of setting the cookie. */
  app.post("/api/auth/login", async (req, reply) => {
    const accounts = enabled();
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown; client?: unknown };
    const name = typeof body.username === "string" ? body.username.trim().slice(0, 64) : "";
    // shortcut: by address only, so nobody can lock an account out by failing on its name; a guesser with many
    // addresses isn't held back. Exposed to the internet, add `user:${name.toLowerCase()}` back.
    const keys = [`ip:${req.ip}`];
    const wait = throttle.wait(keys);
    if (wait) throw new HttpError(429, msg("tooManyAttempts", { seconds: wait }));
    const password = body.password;
    // Counted as a failure before checking (a success clears it): many attempts sent at once can't all slip in
    // before the first one fails.
    throttle.fail(keys);
    const user = name && typeof password === "string" ? await checkingPassword(() => accounts.login(name, password)) : null;
    if (!user) {
      // One line per failure, with the address: what fail2ban and the like watch for.
      app.log.warn({ event: "login_failed", user: name, ip: req.ip }, "login failed");
      throw new HttpError(401, msg("wrongLogin"));
    }
    throttle.succeed(keys);
    return signIn(req, reply, user, body.client === "app" ? "app" : "web");
  });

  /** For apps: the key to sign stream URLs with (?st=, one track each), valid for hours, ended with the session. */
  app.post("/api/auth/stream-link", async (req) => enabled().streamLink(req.sessionId!));

  // A change to the library, from any device: the account's other devices are told, to fetch it again (sync.ts).
  // The history route tells them itself, with the new history.
  app.addHook("onResponse", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || reply.statusCode >= 400) return;
    const parts = libraryParts(req.routeOptions.url ?? "");
    for (const part of parts) sync.changed(req.user?.id ?? DEFAULT_USER, part, deviceOf(req));
  });

  /** A single-use ticket to open the device connection with (WebSocket on /api/sync, see sync.ts). */
  app.post("/api/sync/ticket", async (req) => sync.ticket(req.user?.id ?? DEFAULT_USER, req.sessionId));
  // WebSocket connections skip Fastify's routes and hooks: the ticket is the check. Anything else is hung up on.
  app.server.on("upgrade", (req, socket, head) => {
    if (!sync.upgrade(req, socket, head)) socket.destroy();
  });

  app.post("/api/auth/logout", async (req, reply) => {
    if (req.sessionId) users?.endSession(req.sessionId);
    reply.header("set-cookie", sessionCookie("", req.protocol === "https", 0));
    return reply.code(204).send();
  });

  /** Changes your own password (needed after a temporary one) and signs out your other devices. */
  app.post("/api/auth/password", async (req) => {
    const accounts = enabled();
    const me = req.user!;
    const body = (req.body ?? {}) as { current?: unknown; password?: unknown };
    const keys = [`password:${me.id}`];
    const wait = throttle.wait(keys);
    if (wait) throw new HttpError(429, msg("tooManyAttempts", { seconds: wait }));
    const current = body.current;
    throttle.fail(keys);
    if (typeof current !== "string" || !(await checkingPassword(() => accounts.checkCurrent(me.id, current)))) {
      app.log.warn({ event: "password_change_failed", user: me.username, ip: req.ip }, "wrong current password");
      throw new HttpError(400, msg("wrongPassword"));
    }
    throttle.succeed(keys);
    const password = checkPassword(body.password);
    if (password === current) throw new HttpError(400, msg("samePassword"));
    const user = await checkingPassword(() => accounts.changePassword(me.id, password));
    accounts.endOtherSessions(me.id, req.sessionId!);
    return { user };
  });

  // Managing accounts: admins only, and never their own (no locking yourself out).

  app.get("/api/users", async (req) => {
    admin(req);
    return { users: enabled().list() };
  });

  /** A new account and its temporary password, shown once: the user changes it at the first sign-in. */
  app.post("/api/users", async (req) => {
    admin(req);
    const body = (req.body ?? {}) as { username?: unknown; role?: unknown };
    return enabled().create(checkUsername(body.username), role(body.role));
  });

  app.patch("/api/users/:uid", async (req) => {
    const id = otherUser(req);
    return { user: enabled().setRole(id, role((req.body as { role?: unknown } | null)?.role)) };
  });

  /** Forgotten password: a new temporary one, and the user's devices are signed out. */
  app.post("/api/users/:uid/password", async (req) => ({ password: await enabled().reset(otherUser(req)) }));

  /** Deletes the account and its library. */
  app.delete("/api/users/:uid", async (req, reply) => {
    enabled().delete(otherUser(req));
    return reply.code(204).send();
  });

  // System: yt-dlp status and one-click update

  app.get("/api/system", (req) => systemInfo(langOf(req)));

  /** The server's log of the last 24 hours (Settings > Advanced > Export logs). Admins only, with accounts on. */
  app.get("/api/logs", (req) => {
    if (users) admin(req);
    return { lines: recentLogs() };
  });

  app.post("/api/system/ytdlp", async (req) => {
    if (users) admin(req);
    const { channel } = (req.body ?? {}) as { channel?: string };
    return presentJob(startJob((channel === "nightly" ? "nightly" : "stable") satisfies Channel), langOf(req));
  });

  // Discovery

  app.get("/api/search", async (req) => {
    const { q, type } = req.query as { q?: string; type?: string };
    return { tracks: await search(query(q), type === "video" ? "video" : "song", langOf(req)) };
  });

  app.get("/api/suggest", async (req) => {
    const { q } = req.query as { q?: string };
    if (!q?.trim()) return { suggestions: [] };
    return { suggestions: await suggestions(q.trim().slice(0, 100), langOf(req)).catch(() => []) };
  });

  app.get("/api/radio/:id", async (req) => ({ tracks: await radio(videoId(req.params)) }));

  // Podcasts and live streams: apart from the music (no stats, no history), see podcasts.ts and live.ts.

  /** Shows for a search; ?more= the next ones (the same goes for live streams). */
  app.get("/api/podcasts/search", async (req) => {
    const { q, more } = req.query as { q?: string; more?: string };
    return searchPodcasts(query(q), langOf(req), typeof more === "string" && more ? more : undefined);
  });

  /** A show and its newest episodes; ?more= the next (older) ones. */
  app.get("/api/podcasts/:id", async (req) => {
    const { more } = req.query as { more?: string };
    return podcast((req.params as { id: string }).id, langOf(req), typeof more === "string" && more ? more : undefined);
  });

  app.get("/api/live/search", async (req) => {
    const { q, more } = req.query as { q?: string; more?: string };
    return searchLive(query(q), langOf(req), typeof more === "string" && more ? more : undefined);
  });

  // Browse by genre: genre → its artists or all its songs → an artist's top songs

  app.get("/api/genres", async (req) => ({ genres: await genres(langOf(req)) }));

  // Genres (MusicBrainz and ListenBrainz, or Last.fm while MUSIKAVA_LASTFM_KEY works): whether they're on and from
  // where, the genres of a list of artists (the statistics), a genre's artists, songs and albums, and the radio from
  // one genre to another.
  app.get("/api/lastfm", async () => ({ enabled: genresEnabled(), own: lastfmKeyFromSettings(), lastfm: lastfmInUse() }));
  app.post("/api/genres/artists", async (req) => {
    const { names } = (req.body ?? {}) as { names?: unknown };
    if (!Array.isArray(names)) throw new HttpError(400, msg("invalidTag"));
    return tagsOfArtists(names.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => n.trim().slice(0, 200)));
  });
  app.get("/api/tags/popular", async () => ({ tags: await popularTags() }));
  const tagOf = (v: unknown) => {
    const tag = typeof v === "string" ? v.trim().slice(0, 60) : "";
    if (!tag) throw new HttpError(400, msg("invalidTag"));
    return tag;
  };
  app.get("/api/tags/:tag/artists", async (req) => ({
    artists: await genreArtistsOf(tagOf((req.params as { tag: string }).tag), youtubeFinder(langOf(req))),
  }));
  app.get("/api/tags/:tag/songs", async (req) => ({
    tracks: await genreSongsOf(tagOf((req.params as { tag: string }).tag), youtubeFinder(langOf(req))),
  }));
  app.get("/api/tags/:tag/albums", async (req) => ({
    albums: await genreAlbumsOf(tagOf((req.params as { tag: string }).tag), youtubeFinder(langOf(req))),
  }));
  app.get("/api/genre-radio", async (req) => {
    const q = req.query as { from?: string; to?: string; mode?: string };
    return genreRadio(tagOf(q.from), q.to ? tagOf(q.to) : null, youtubeFinder(langOf(req)), 30, q.mode === "mix" ? "mix" : "fade");
  });
  // YouTube Music's genres and Last.fm's as one list, and one genre's other half (its tag, or its YouTube page).
  app.get("/api/genres/all", async (req) => ({ genres: await allGenres(langOf(req)) }));
  app.get("/api/genres/match", async (req) => {
    const q = req.query as { id?: string; tag?: string };
    if (q.id && !GENRE_ID.test(q.id)) throw new HttpError(400, msg("invalidGenre"));
    return matchGenre(langOf(req), { id: q.id, tag: q.tag ? tagOf(q.tag) : undefined });
  });

  // Discover (Home): the catalog's picks (the same for everyone) and the moods, as in YouTube Music.
  app.get("/api/home", (req) => home(langOf(req)));
  /** A Discover shelf's "See all": its YouTube Music page in full (`browseId` and `params` from the shelf's `more`). */
  app.get("/api/discover/more", async (req) => {
    const q = req.query as { browseId?: string; params?: string };
    const link = { browseId: q.browseId, ...(q.params ? { params: q.params } : {}) };
    if (!isMoreLink(link)) throw new HttpError(400, msg("invalidMoreLink"));
    return moreSection(link, langOf(req));
  });
  app.get("/api/moods", async (req) => ({ moods: await moods(langOf(req)) }));

  /** This person's Weekly Mix (null with an empty library): from their own favorites, history and recent plays. */
  // Each account's mix of the week, kept in <data>/mixes: the same on every device, through restarts.
  const mixShelf: MixShelf = {
    get: async (who, week) => {
      const kept = JSON.parse(await fs.promises.readFile(path.join(config.dataDir, "mixes", `${who}.json`), "utf8")) as { week?: string; tracks?: unknown };
      return kept.week === week && Array.isArray(kept.tracks) ? kept.tracks.flatMap((t) => { try { return [library.sanitizeTrack(t)]; } catch { return []; } }) : null;
    },
    set: async (who, week, tracks) => {
      const dir = path.join(config.dataDir, "mixes");
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, `${who}.json`), JSON.stringify({ week, tracks }));
    },
  };
  // Each account's Daily Mixes of the day, kept in <data>/mixes/daily-<account>.json (see dailymix.ts).
  const dailyShelf: DailyShelf = {
    get: async (who, day) => {
      const kept = JSON.parse(await fs.promises.readFile(path.join(config.dataDir, "mixes", `daily-${who}.json`), "utf8")) as { day?: string; mixes?: unknown };
      if (kept.day !== day || !Array.isArray(kept.mixes)) return null;
      return kept.mixes.flatMap((m: { title?: unknown; subtitle?: unknown; items?: unknown }) => {
        if (typeof m?.title !== "string" || !Array.isArray(m.items)) return [];
        const items = m.items.flatMap((t) => { try { return [library.sanitizeTrack(t)]; } catch { return []; } });
        return [{ title: m.title, subtitle: typeof m.subtitle === "string" ? m.subtitle : "", kind: "tracks" as const, items }];
      });
    },
    set: async (who, day, mixes) => {
      const dir = path.join(config.dataDir, "mixes");
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, `daily-${who}.json`), JSON.stringify({ day, mixes }));
    },
  };
  /** This person's Daily Mixes (none with nothing played): one per kind of music they listen to. */
  app.get("/api/daily-mixes", async (req) => {
    const lib = libOf(req);
    const [l, top] = await Promise.all([lib.getLibraryLite(), lib.topPlays(Date.now() - 90 * 24 * 3600_000, 120)]);
    const mixes = await dailyMixes(
      String(req.user?.id ?? DEFAULT_USER),
      { top: top.map((p) => ({ track: p.track, count: p.count })), favorites: l.favorites, history: l.history },
      langOf(req),
      tagsOfArtists,
      dailyShelf,
    ).catch(() => []);
    return { mixes };
  });

  /** Discover your artists: today's mix of the followed artists' songs one hasn't heard, the same on every device. */
  app.get("/api/your-artists", async (req) => {
    const lib = libOf(req);
    const [l, plays] = await Promise.all([lib.getLibraryLite(), lib.topPlays(0, YOUR_ARTISTS_PLAYS)]);
    const lang = langOf(req);
    const tracks = await yourArtistsMix(
      String(req.user?.id ?? DEFAULT_USER),
      { plays: plays.map((p) => ({ track: p.track, count: p.count })), artists: l.artists },
      (id) => artistSongs(id, lang).then((tracks) => ({ tracks })),
      dailyShelf,
    ).catch(() => []);
    return { tracks };
  });

  app.get("/api/weekly-mix", async (req) => {
    const lib = libOf(req);
    const [library, top] = await Promise.all([lib.getLibraryLite(), lib.topPlays(Date.now() - 28 * 24 * 3600_000, 30)]);
    const mix = await weeklyMix(
      String(req.user?.id ?? DEFAULT_USER),
      { favorites: library.favorites, history: library.history, top: top.map((p) => p.track) },
      langOf(req),
      undefined,
      mixShelf,
    ).catch(() => null);
    return { mix };
  });

  app.get("/api/genres/:gid", async (req) => {
    const { gid } = req.params as { gid: string };
    if (!GENRE_ID.test(gid)) throw new HttpError(400, msg("invalidGenre"));
    return genre(gid, langOf(req));
  });

  /** "Load more" for a genre's artists: `offset` is how many the app already shows. */
  app.get("/api/genres/:gid/artists", async (req) => {
    const { gid } = req.params as { gid: string };
    const offset = Number((req.query as { offset?: string }).offset ?? 0);
    if (!GENRE_ID.test(gid)) throw new HttpError(400, msg("invalidGenre"));
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000) throw new HttpError(400, msg("invalidOffset"));
    return genreArtists(gid, offset, langOf(req));
  });

  app.get("/api/artists/:aid/videos", async (req) => {
    const { aid } = req.params as { aid: string };
    const { kind, more } = req.query as { kind?: string; more?: string };
    if (!ARTIST_ID.test(aid)) throw new HttpError(400, msg("invalidArtist"));
    return artistVideos(aid, kind === "live" ? "live" : "videos", langOf(req), typeof more === "string" && more ? more : undefined);
  });

  app.get("/api/artists/:aid", async (req) => {
    const { aid } = req.params as { aid: string };
    if (!ARTIST_ID.test(aid)) throw new HttpError(400, msg("invalidArtist"));
    return artist(aid, langOf(req));
  });

  // The profile: the most played (the last 3 months, or ever) and artists to try.
  // ?since= (ms) for a period of your own; first: the oldest play on record, so a period doesn't reach past it.
  app.get("/api/profile/top", async (req) => {
    const { range, since: from, limit } = req.query as { range?: string; since?: string; limit?: string };
    const asked = Math.trunc(Number(from));
    const since = Number.isFinite(asked) && asked > 0 ? Math.min(asked, Date.now()) : range === "all" ? 0 : Date.now() - PROFILE_RANGE_MS;
    const n = Math.min(Math.max(Math.trunc(Number(limit)) || 5, 1), 100);
    const lib = libOf(req);
    return { plays: await lib.topPlays(since, n), first: await lib.firstPlay() };
  });

  // Your listening, for the statistics: every play in a period, the tracks they name, and the first play on record.
  app.get("/api/profile/log", async (req) => {
    const q = req.query as { since?: string; until?: string };
    const until = Math.min(Math.trunc(Number(q.until)) || Date.now(), Date.now());
    const since = Math.max(Math.trunc(Number(q.since)) || 0, 0);
    const lib = libOf(req);
    const log = await lib.playLog(since, until);
    // Rows name tracks by their place in the list: much smaller than repeating every track.
    const at = new Map(log.tracks.map((t, i) => [t.id, i]));
    return {
      tracks: log.tracks,
      rows: log.rows.flatMap(([id, when, n, restored]) => (at.has(id) ? [[at.get(id)!, when, n, restored]] : [])),
      first: await lib.firstPlay(),
      dated: log.dated,
    };
  });

  // Settings that follow the account to every device (the accent colour, the profile's default period, the name
  // Home greets you with, the language).
  const settingsOf = (req: FastifyRequest) => path.join(config.dataDir, "settings", `${req.user?.id ?? DEFAULT_USER}.json`);
  const readSettings = async (req: FastifyRequest): Promise<AccountSettings> => {
    try {
      return cleanSettings(JSON.parse(await fs.promises.readFile(settingsOf(req), "utf8")));
    } catch {
      return { accent: null, profilePeriod: null, greetName: null, lang: null, savedColors: null, fileEdits: null, fileCovers: null, fileHidden: null };
    }
  };
  app.get("/api/profile/settings", async (req) => readSettings(req));
  // Room for the edits of thousands of files of one's own (fileEdits).
  app.put("/api/profile/settings", { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const file = settingsOf(req);
    // One save at a time per account: two devices saving together neither collide nor drop each other's change.
    return oneAtATime(file, async () => {
      const next = cleanSettings({ ...(await readSettings(req)), ...body });
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await writeAtomic(file, JSON.stringify(next));
      return next;
    });
  });

  // The apps' latest builds (appUpdates.ts): what there is, a link the system's browser can open, and the file.
  const updates = appUpdates(config.dataDir, config.updateRepo ?? "", config.updateChannel, app.log, config.updatePlatforms.platforms);
  if (config.updatePlatforms.unknown.length > 0) {
    app.log.warn({ unknown: config.updatePlatforms.unknown, known: PLATFORMS }, "MUSIKAVA_UPDATE_PLATFORMS: names not known, left out");
  }
  // A server that keeps the files hands them out; one that doesn't (the desktop app's own) links to the release.
  const keepsUpdates = !!config.updateRepo && !opts.portFallback;
  app.get("/api/app/updates", async () => (keepsUpdates || !config.updateRepo ? updates.files() : updates.links()));
  // "Check now" in Settings: the server asks GitHub at once and downloads what's new; the page asks back until done.
  app.post("/api/app/updates/check", async () => {
    if (!keepsUpdates) throw new HttpError(404, msg("noAppUpdate"));
    updates.checkNow();
    return { checking: true };
  });
  app.get("/api/app/updates/check", async () => ({ checking: keepsUpdates && updates.checking() }));
  app.post("/api/app/updates/:platform/link", async (req) => {
    const { platform } = req.params as { platform: string };
    if (!isPlatform(platform) || !updates.pathOf(platform)) throw new HttpError(404, msg("noAppUpdate"));
    if (!users) return { path: `/api/app/file/${platform}` };
    const l = users.streamLink(req.sessionId!);
    const sig = createHmac("sha256", l.key).update(`app/${platform}`).digest("base64url");
    return { path: `/api/app/file/${platform}?st=${encodeURIComponent(`${l.session}.${l.expiresAt}.${sig}`)}` };
  });
  app.get("/api/app/file/:platform", async (req, reply) => {
    const { platform } = req.params as { platform: string };
    const f = isPlatform(platform) ? updates.pathOf(platform) : null;
    if (!f) throw new HttpError(404, msg("noAppUpdate"));
    reply.header("content-disposition", `attachment; filename="${f.name}"`);
    const mime = platform === "android" ? "application/vnd.android.package-archive" : "application/octet-stream";
    return serveFile(req, reply, f.file, mime);
  });

  // The profile picture: one per account, kept as a small image (data: URL) in the data folder.
  const pictureOf = (req: FastifyRequest) => path.join(config.dataDir, "avatars", `${req.user?.id ?? DEFAULT_USER}.txt`);
  app.get("/api/profile/image", async (req) => ({
    image: await fs.promises.readFile(pictureOf(req), "utf8").catch(() => null),
  }));
  app.put("/api/profile/image", { bodyLimit: 1_048_576 }, async (req) => {
    const image = (req.body as { image?: unknown } | null)?.image;
    const file = pictureOf(req);
    if (image === null) {
      await fs.promises.rm(file, { force: true });
      return { image: null };
    }
    if (typeof image !== "string" || image.length > 700_000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) {
      throw new HttpError(400, msg("badImage"));
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, image);
    return { image };
  });

  // Worked out from a dozen artist pages: kept a day per account and language, refreshed in the background after.
  const discovered = new Map<string, { at: number; value: Discover | null; running: Promise<Discover> | null }>();
  app.get("/api/profile/discover", async (req) => {
    const lang = langOf(req);
    const key = `${req.user?.id ?? DEFAULT_USER}:${lang}`;
    const lib = libOf(req);
    let e = discovered.get(key);
    if (!e) discovered.set(key, (e = { at: 0, value: null, running: null }));
    const entry = e;
    if (!entry.running && Date.now() - entry.at > DISCOVER_MS) {
      entry.running = (async () => discover(await lib.allPlays(), (await lib.getLibraryLite()).artists, (id) => artist(id, lang)))()
        .then((value) => {
          entry.value = value;
          entry.at = Date.now();
          return value;
        })
        .finally(() => (entry.running = null));
      entry.running.catch(() => {});
    }
    return entry.value ?? (await entry.running!);
  });

  // Off Recently played; or damnatio memoriae: no trace of the track's plays left, the suggestions worked out again.
  app.delete("/api/history/:id", async (req) => ({
    history: await libOf(req).removeFromHistory(videoId(req.params)),
  }));
  app.delete("/api/plays/:id", async (req) => {
    const history = await libOf(req).forget(videoId(req.params));
    const user = `${req.user?.id ?? DEFAULT_USER}:`;
    for (const key of discovered.keys()) if (key.startsWith(user)) discovered.delete(key);
    return { history };
  });

  app.get("/api/albums/:alid", async (req) => {
    const { alid } = req.params as { alid: string };
    if (!ALBUM_ID.test(alid)) throw new HttpError(400, msg("invalidAlbum"));
    return album(alid, langOf(req));
  });

  app.get("/api/search/albums", async (req) => {
    const { q } = req.query as { q?: string };
    return { albums: await searchAlbums(query(q), langOf(req)) };
  });

  app.get("/api/search/playlists", async (req) => {
    const { q } = req.query as { q?: string };
    return { playlists: await searchPlaylists(query(q), langOf(req)) };
  });

  app.get("/api/mix/:pid", async (req) => {
    const { pid } = req.params as { pid: string };
    if (!MIX_ID.test(pid)) throw new HttpError(400, msg("invalidYtPlaylist"));
    return { tracks: await mix(pid, langOf(req)) };
  });

  app.get("/api/yt-playlists/:pid", async (req) => {
    const { pid } = req.params as { pid: string };
    if (!YT_PLAYLIST_ID.test(pid)) throw new HttpError(400, msg("invalidYtPlaylist"));
    return ytPlaylist(pid, langOf(req));
  });

  app.get("/api/search/artists", async (req) => {
    const { q } = req.query as { q?: string };
    return { artists: await findArtists(query(q), langOf(req)) };
  });

  /** The music video for a song, so "Vídeo" mode can show the clip instead of a still cover. */
  app.get("/api/video-for/:id", async (req) => {
    const { title, artist, duration } = req.query as { title?: string; artist?: string; duration?: string };
    if (!title?.trim()) throw new HttpError(400, msg("missingTitle"));
    const track = await findVideoFor(videoId(req.params), title.slice(0, 200), (artist ?? "").slice(0, 200), Number(duration) || 0);
    return { track };
  });

  // Lyrics (LRCLIB)

  /** The track's lyrics, timed when LRCLIB has them timed: `lyrics` is null when there are none. */
  app.get("/api/lyrics/:id", async (req) => {
    const { title, artist, album, duration } = req.query as {
      title?: string;
      artist?: string;
      album?: string;
      duration?: string;
    };
    if (!title?.trim()) throw new HttpError(400, msg("missingTitle"));
    const lyrics = await lyricsFor({
      id: videoId(req.params),
      title: title.slice(0, 200),
      artist: (artist ?? "").slice(0, 200),
      album: (album ?? "").slice(0, 200),
      duration: Number(duration) || 0,
    });
    return { lyrics };
  });

  // Playback

  /** Resolves stream URLs ahead of time so the next track starts instantly. */
  app.post("/api/prepare/:id", async (req) => {
    const r = await resolveStreams(videoId(req.params));
    return { id: r.id, title: r.title, duration: r.duration, hasSdVideo: !!r.video };
  });

  /** How much louder than YouTube's reference the track is (dB), or null: the player evens out the volume with it. */
  app.get("/api/loudness/:id", async (req) => ({ loudnessDb: await loudnessOf(videoId(req.params)).catch(() => null) }));

  /** The video qualities a track comes in here (lines, e.g. 720), under MUSIKAVA_VIDEO_MAX_HEIGHT. */
  app.get("/api/video-qualities/:id", async (req) => videoQualities(videoId(req.params)));

  /**
   * A video downloaded ahead in a quality (?h=, e.g. 1080), so the player can switch to it without waiting: the
   * Auto quality does this when the video is shown big. /hd is the older name for 720.
   */
  const prepareVideo = async (id: string, height: number, reply: FastifyReply) => {
    if (height <= 360 && (await resolveStreams(id)).video) return { ready: true, height: 360 };
    // The player gone (it skipped the track): it no longer waits for this download (see downloadVideo).
    const file = await downloadVideo(id, height, gone(reply));
    // The quality it really has: the nearest under the one asked for, when the video doesn't have that.
    return { ready: true, height: heightOfFile(file) };
  };
  app.post("/api/prepare/:id/video", async (req, reply) => prepareVideo(videoId(req.params), heightOf(req.query), reply));
  app.post("/api/prepare/:id/hd", async (req, reply) => prepareVideo(videoId(req.params), 720, reply));

  /**
   * The audio of a track coming up, fetched into the cache in the background (the answer doesn't wait for it): when
   * it's its turn it plays from the server's disk, at once. The player asks for the next tracks of its queue.
   */
  app.post("/api/prefetch/:id/audio", async (req, reply) => {
    // A file on the server is on its disk already.
    if (FILE_ID.test(playableId(req.params))) return reply.code(202).send({ queued: false });
    const id = videoId(req.params);
    cacheAudio(id).catch((err) => req.log.debug({ videoId: id, err: String(err) }, "Audio fetched ahead failed"));
    return reply.code(202).send({ queued: true });
  });

  /**
   * A track about to be played (a finger on its row): resolved, and its first bytes fetched into memory, so the tap
   * starts at once. The answer doesn't wait for it.
   */
  app.post("/api/warm/:id/audio", async (req, reply) => {
    if (FILE_ID.test(playableId(req.params))) return reply.code(202).send({ queued: false });
    warmAudio(videoId(req.params));
    return reply.code(202).send({ queued: true });
  });

  /** From the cache when it was fetched ahead, its first bytes from memory when warmed, else from YouTube. */
  app.get("/api/stream/:id/audio", async (req, reply) => {
    const id = playableId(req.params);
    // A file on the server, or a YouTube track the server saved: from its disk, without asking YouTube.
    const local = files ? await files.audio(id) : null;
    if (local) return serveFile(req, reply, local.file, local.mime);
    if (FILE_ID.test(id)) throw new HttpError(404, msg("fileNotFound"));
    const cached = cachedAudio(id);
    if (cached) return serveFile(req, reply, cached.file, cached.mime);
    const head = await headOf(id);
    return head ? serveHead(req, reply, id, head) : proxyStream(req, reply, id, "audio");
  });

  /** A live stream's audio, endless, through FFmpeg (liveStream.ts). */
  app.get("/api/stream/:id/live", async (req, reply) => serveLive(reply, videoId(req.params)));

  /** ?h= a quality (e.g. 1080), downloaded first; none (or 360) the ready-made SD stream, when YouTube has one. */
  app.get("/api/stream/:id/video", async (req, reply) => {
    const id = videoId(req.params);
    const height = heightOf(req.query);
    if (height <= 360) {
      const resolved = await resolveStreams(id);
      if (resolved.video) return proxyStream(req, reply, id, "video");
    }
    return serveFile(req, reply, await downloadVideo(id, height || 360, gone(reply)), "video/mp4");
  });

  // Music files on the server (serverFiles.ts): the same for every account.

  const filesOn = () => {
    if (!files) throw new HttpError(404, msg("filesOff"));
    return files;
  };
  const who = (req: FastifyRequest): Who => ({
    id: req.user?.id ?? DEFAULT_USER,
    admin: !req.user || req.user.role === "admin",
    name: req.user?.username ?? "local",
  });
  const fileId = (req: FastifyRequest) => `srv:${(req.params as { fid?: string }).fid ?? ""}`;
  const filesChanged = (req: FastifyRequest) => sync.changedForAll("files", deviceOf(req));

  app.get("/api/files", async (req) => ({ files: filesOn().list(who(req)) }));

  // An upload is the file itself as the body (no multipart), streamed to disk; its name in a header.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));
  // A piece as base64 text: the phones' HTTP bridge carries text only (bytes would be mangled as UTF-8).
  app.addContentTypeParser("application/x-musikava-base64", { parseAs: "string", bodyLimit: 8 * 1024 * 1024 }, (_req, body, done) =>
    done(null, Readable.from([Buffer.from(String(body), "base64")])),
  );
  app.post("/api/files", async (req) => {
    const raw = req.headers["x-musikava-file-name"];
    let name = "";
    try {
      name = typeof raw === "string" ? decodeURIComponent(raw) : "";
    } catch {
      // A broken name: refused below as not music.
    }
    const file = await filesOn().upload(who(req), path.basename(name), req.body as Readable);
    filesChanged(req);
    return { file };
  });

  // The same in pieces (phones: a big file can't cross their bridge in one request): begin, pieces, finish.
  const pieceId = (req: FastifyRequest) => {
    const id = (req.params as { uid?: string }).uid ?? "";
    if (!/^[0-9a-f]{24}$/.test(id)) throw new HttpError(404, msg("uploadGone"));
    return id;
  };
  app.post("/api/files/uploads", async (req) => {
    const name = (req.body as { name?: unknown } | null)?.name;
    return filesOn().beginPieces(who(req), path.basename(typeof name === "string" ? name.slice(0, 300) : ""));
  });
  app.put("/api/files/uploads/:uid", async (req) => {
    const at = Number((req.query as { at?: unknown }).at);
    if (!Number.isSafeInteger(at) || at < 0) throw new HttpError(409, msg("uploadOutOfStep"));
    return filesOn().addPiece(who(req), pieceId(req), at, req.body as Readable);
  });
  app.post("/api/files/uploads/:uid/done", async (req) => {
    const name = (req.body as { name?: unknown } | null)?.name;
    const file = await filesOn().finishPieces(who(req), pieceId(req), path.basename(typeof name === "string" ? name.slice(0, 300) : ""));
    filesChanged(req);
    return { file };
  });

  app.post("/api/files/save", async (req) => {
    const file = await filesOn().save(who(req), library.sanitizeTrack((req.body as { track?: unknown } | null)?.track));
    filesChanged(req);
    return { file };
  });

  app.patch("/api/files/:fid", async (req) => {
    const file = filesOn().edit(who(req), fileId(req), sanitizeEdits(req.body));
    filesChanged(req);
    return { file };
  });

  app.put("/api/files/:fid/cover", { bodyLimit: 1_048_576 }, async (req) => {
    const file = await filesOn().setCover(who(req), fileId(req), (req.body as { image?: unknown } | null)?.image);
    filesChanged(req);
    return { file };
  });

  app.delete("/api/files/:fid", async (req, reply) => {
    await filesOn().remove(who(req), fileId(req));
    filesChanged(req);
    return reply.code(204).send();
  });

  app.get("/api/files/:fid/cover", async (req, reply) => {
    const cover = await filesOn().cover(fileId(req));
    if (!cover) throw new HttpError(404, msg("fileNotFound"));
    return reply.header("content-type", cover.mime).header("cache-control", "private, max-age=3600").send(cover.bytes);
  });

  // Library

  app.get("/api/library", (req) => libOf(req).getLibraryLite());

  /** The play log: one artist's tracks (most played first), or all of it (for backups). */
  app.get("/api/plays", async (req) => {
    const { artist, name } = req.query as { artist?: string; name?: string };
    if (artist === undefined) return { plays: await libOf(req).allPlays() };
    if (!ARTIST_ID.test(artist)) throw new HttpError(400, msg("invalidArtist"));
    return { plays: await libOf(req).playsFor(artist, String(name ?? "").slice(0, 300)) };
  });

  /** Restores a backup file exported by any Musikava instance. Big libraries need more than the 1 MB default body. */
  app.post("/api/library/import", { bodyLimit: 25 * 1024 * 1024 }, async (req) => {
    const body = (req.body ?? {}) as { backup?: { format?: unknown; version?: unknown; library?: unknown }; mode?: unknown };
    const backup = body.backup;
    if (backup?.format !== "musikava-backup" && backup?.format !== "musike-backup") throw new HttpError(400, msg("notBackup"));
    if (typeof backup.version !== "number" || backup.version > 1) {
      throw new HttpError(400, msg("newerBackup"));
    }
    return libOf(req).importLibrary(backup.library, body.mode === "replace" ? "replace" : "merge");
  });

  app.put("/api/favorites/:id", async (req) => {
    const track = library.sanitizeTrack(req.body);
    if (track.id !== videoId(req.params)) throw new HttpError(400, msg("idMismatch"));
    return { favorites: await libOf(req).addFavorite(track) };
  });

  /** Bulk add, e.g. from the list search. */
  app.post("/api/favorites", async (req) => {
    const { tracks } = (req.body ?? {}) as { tracks?: unknown };
    if (!Array.isArray(tracks)) throw new HttpError(400, msg("tracksRequired"));
    return { favorites: await libOf(req).addFavorites(tracks.slice(0, 500).map(library.sanitizeTrack)) };
  });

  app.delete("/api/favorites/:id", async (req) => ({ favorites: await libOf(req).removeFavorite(videoId(req.params)) }));

  // ?at=: when the track was played (ms), for plays a phone made while the server was out of reach.
  app.post("/api/history", async (req) => {
    const history = await libOf(req).pushHistory(library.sanitizeTrack(req.body), (req.query as { at?: unknown }).at);
    sync.changed(req.user?.id ?? DEFAULT_USER, "history", deviceOf(req), history);
    return { history };
  });

  /** The Search page's "Recent" list: what you searched for, opened or played. */
  app.get("/api/recent", async (req) => ({ recent: await libOf(req).recent() }));

  app.post("/api/recent", async (req) => ({ recent: await libOf(req).pushRecent(library.sanitizeRecent(req.body)) }));

  app.delete("/api/recent/:kind/:id", async (req) => {
    const { kind, id } = req.params as { kind: string; id: string };
    return { recent: await libOf(req).removeRecent(kind.slice(0, 20), id.slice(0, 200)) };
  });

  app.delete("/api/recent", async (req) => ({ recent: await libOf(req).clearRecent() }));

  /** Artists and albums kept in the library. */
  app.put("/api/library/artists/:aid", async (req) => {
    const saved = library.sanitizeArtist(req.body);
    if (saved.id !== (req.params as { aid: string }).aid) throw new HttpError(400, msg("idMismatch"));
    return { artists: await libOf(req).saveArtist(saved) };
  });

  app.delete("/api/library/artists/:aid", async (req) => {
    const { aid } = req.params as { aid: string };
    if (!ARTIST_ID.test(aid)) throw new HttpError(400, msg("invalidArtist"));
    return { artists: await libOf(req).removeArtist(aid) };
  });

  app.put("/api/library/albums/:alid", async (req) => {
    const saved = library.sanitizeAlbum(req.body);
    if (saved.id !== (req.params as { alid: string }).alid) throw new HttpError(400, msg("idMismatch"));
    return { albums: await libOf(req).saveAlbum(saved) };
  });

  app.put("/api/library/yt-playlists/:pid", async (req) => {
    const saved = library.sanitizeYtPlaylist(req.body);
    if (saved.id !== (req.params as { pid: string }).pid) throw new HttpError(400, msg("idMismatch"));
    return { ytPlaylists: await libOf(req).saveYtPlaylist(saved) };
  });

  app.delete("/api/library/yt-playlists/:pid", async (req) => {
    const { pid } = req.params as { pid: string };
    if (!YT_PLAYLIST_ID.test(pid)) throw new HttpError(400, msg("invalidYtPlaylist"));
    return { ytPlaylists: await libOf(req).removeYtPlaylist(pid) };
  });

  app.delete("/api/library/albums/:alid", async (req) => {
    const { alid } = req.params as { alid: string };
    if (!ALBUM_ID.test(alid)) throw new HttpError(400, msg("invalidAlbum"));
    return { albums: await libOf(req).removeAlbum(alid) };
  });

  app.post("/api/playlists", async (req) => {
    const body = (req.body ?? {}) as { name?: unknown; tracks?: unknown };
    const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, 500).map(library.sanitizeTrack) : [];
    return libOf(req).createPlaylist(typeof body.name === "string" ? body.name : "", tracks);
  });

  app.patch("/api/playlists/:pid", async (req) => {
    const { pid } = req.params as { pid: string };
    const { name } = (req.body ?? {}) as { name?: unknown };
    return libOf(req).renamePlaylist(pid, typeof name === "string" ? name : "");
  });

  app.delete("/api/playlists/:pid", async (req, reply) => {
    await libOf(req).deletePlaylist((req.params as { pid: string }).pid);
    return reply.code(204).send();
  });

  /** One track, or `{ tracks: [...] }` to add many at once. */
  app.post("/api/playlists/:pid/tracks", async (req) => {
    const body = (req.body ?? {}) as { tracks?: unknown };
    const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, 500).map(library.sanitizeTrack) : library.sanitizeTrack(req.body);
    return libOf(req).addToPlaylist((req.params as { pid: string }).pid, tracks);
  });

  /**
   * The radio playlist for a radio just started (`{ name, seed, tracks }`, the tracks as queued): the one there was,
   * not saved, goes. The app asks first when that one had been changed.
   */
  app.post("/api/playlists/radio", async (req) => {
    const body = (req.body ?? {}) as { name?: unknown; seed?: unknown; tracks?: unknown };
    const seed = typeof body.seed === "string" && VIDEO_ID.test(body.seed) ? body.seed : "";
    if (!seed) throw new HttpError(400, msg("invalidTrack"));
    const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, 500).map(library.sanitizeTrack) : [];
    return libOf(req).createRadioPlaylist(typeof body.name === "string" ? body.name : "", seed, tracks);
  });

  /** A radio playlist's kept tracks, or its regenerated tracks: `{ tracks?, kept?, discarded? }`. */
  app.patch("/api/playlists/:pid/radio", async (req) =>
    libOf(req).updateRadioPlaylist((req.params as { pid: string }).pid, library.sanitizeRadioPatch(req.body)),
  );

  /** A radio playlist saved as a playlist like the others. */
  app.post("/api/playlists/:pid/save", async (req) => libOf(req).saveRadioPlaylist((req.params as { pid: string }).pid));

  /** The playlist's tracks in a new order: `{ ids: [...] }`. */
  app.put("/api/playlists/:pid/order", async (req) => {
    const { ids } = (req.body ?? {}) as { ids?: unknown };
    if (!Array.isArray(ids)) throw new HttpError(400, msg("tracksRequired"));
    const clean = ids.slice(0, 5000).filter((id): id is string => typeof id === "string" && VIDEO_ID.test(id));
    return libOf(req).reorderPlaylist((req.params as { pid: string }).pid, clean);
  });
  app.delete("/api/playlists/:pid/tracks/:id", async (req) =>
    libOf(req).removeFromPlaylist((req.params as { pid: string }).pid, videoId(req.params)),
  );

  // Web app (production build)

  if (existsSync(config.webDist)) {
    // Wildcard mode resolves files per request, so rebuilding the web app never needs a server restart.
    // index.html goes through page() below, never as a plain file.
    await app.register(fastifyStatic, { root: config.webDist, index: false });
    // The page, with MUSIKAVA_LANG in it: the app's language on devices that haven't picked one. Read again when the
    // web app is rebuilt.
    let shell: { mtime: number; html: string } | null = null;
    const page = async (_req: unknown, reply: FastifyReply) => {
      const file = path.join(config.webDist, "index.html");
      const mtime = (await fs.promises.stat(file)).mtimeMs;
      if (shell?.mtime !== mtime) {
        const html = await fs.promises.readFile(file, "utf8");
        shell = { mtime, html: html.replace("<head>", `<head>\n    <meta name="musikava-lang" content="${config.appLang}" />`) };
      }
      return reply.header("cache-control", "no-cache").type("text/html; charset=utf-8").send(shell.html);
    };
    app.get("/", page);
    app.get("/index.html", page);
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) return page(req, reply);
      reply.code(404).send({ error: tr(langOf(req), msg("routeNotFound")) });
    });
  }

  const host = opts.host ?? config.host;
  const preferred = opts.port ?? config.port;
  const port = opts.portFallback ? await freePort(preferred, host) : preferred;
  try {
    await app.listen({ port, host });
  } catch (e) {
    sync.close();
    store.close();
    throw e;
  }

  pruneCache().catch(() => {});
  // Discover on Home asks YouTube Music for a dozen pages (charts, moods, new releases): made ready in the server's
  // language (MUSIKAVA_LANG) a little after starting and kept ready, so Home doesn't wait for them, nor does a phone
  // give up on a slow first answer and fall back on its own feed.
  const warmHome = () => void home(config.appLang).catch(() => {});
  const firstWarm = setTimeout(warmHome, 15_000);
  const keepWarm = setInterval(warmHome, 14 * 60_000);
  firstWarm.unref();
  keepWarm.unref();
  const stopChannel = config.ytdlpChannel ? keepChannel(config.ytdlpChannel) : () => {};
  const stopBackups = keepBackups(store);
  // Not in the Windows app's own server (it picks a free port): it has no devices to update.
  const stopUpdates = keepsUpdates ? updates.keep() : () => {};
  return {
    // The port it listens on: the one asked for, or the system's pick when asked for 0 (the tests).
    port: (app.server.address() as AddressInfo | null)?.port ?? port,
    tools: found,
    library: store.kind,
    accounts: !users ? "off" : users.needsSetup() ? "setup" : "on",
    setupCode: users?.needsSetup() ? code : null,
    close: async () => {
      if (keepScanning) clearInterval(keepScanning);
      clearTimeout(firstWarm);
      clearInterval(keepWarm);
      stopChannel();
      stopBackups();
      stopUpdates();
      sync.close();
      await app.close();
      store.close();
    },
  };
}

/** First free port from `start` (up to 10 tries), so a second copy or a dev server doesn't block launch. */
async function freePort(start: number, host: string): Promise<number> {
  for (let port = start; port < start + 10; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer()
        .once("error", () => resolve(false))
        .once("listening", () => probe.close(() => resolve(true)))
        .listen(port, host);
    });
    if (free) return port;
  }
  throw new HttpError(500, msg("noFreePort", { from: start, to: start + 9 }));
}
