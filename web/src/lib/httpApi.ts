import { getLang, getT } from "../i18n";
import { deviceId } from "./device";
import {
  type FileEdits,
  type ServerFile,
  ApiError,
  authEvents,
  type AppFiles,
  type AppPlatform,
  type AuthStatus,
  type AuthUser,
  type Channel,
  type ErrorCode,
  type ImportResult,
  type Lyrics,
  type MusikavaApi,
  type PlayLog,
  type Prepared,
  type ProfileSettings,
  type SystemInfo,
  type SystemJob,
  type TopRange,
  type UserInfo,
  type UploadSource,
} from "./apiTypes";
import type { AlbumCard, AlbumPage, AnyGenre, ArtistCard, DailyMixSection, ArtistPage, Discover, Genre, GenreArtist, GenrePage, GenreRadio, GenreTag, HomeFeed, HomeSection, Library, MoreLink, PlayEntry, Playlist, PlaylistCard, PodcastCard, PodcastPage, RadioMode, RadioPatch, RecentInput, RecentItem, RecentKind, SavedAlbum, SavedArtist, SavedYtPlaylist, Station, Track, YtPlaylistPage } from "./types";

/**
 * The Musikava server over HTTP, as a backend for the app: the web and desktop apps talk to the server they were
 * loaded from (lib/api.ts), the Android app to the server it is connected to (native/api.ts, in server mode).
 */

/** The server answers errors (and YouTube Music answers names, like genres) in the app's language. */
const LANG_HEADER = "x-musikava-lang";

export interface HttpBackendOptions {
  /** "" for the server the page came from; otherwise the server's address, e.g. "http://192.168.1.10:4180". */
  base: string;
  fetch: typeof fetch;
  /** Apps: the session token they send as "Authorization: Bearer" (web pages use the cookie instead). */
  token?: { get(): string | null; set(token: string | null): void };
  /** Sent with every request (e.g. the app's own User-Agent). */
  headers?: Record<string, string>;
  /** Bodies can only be text (the phones' HTTP bridge): file pieces go as base64. */
  textBodies?: boolean;
}

/** An upload's piece: big enough to be quick, small enough for the phones' bridge. */
const PIECE = 4 * 1024 * 1024;

const base64Of = (blob: Blob) =>
  new Promise<string>((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });

export function httpBackend(opts: HttpBackendOptions) {
  async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
    const { json: given, ...rest } = init ?? {};
    // Android's HTTP stack labels a request without a body as a form, which the server refuses: requests that
    // change something always carry JSON, an empty object when there's nothing to send.
    const method = (rest.method ?? "GET").toUpperCase();
    const json = given !== undefined ? given : method !== "GET" && method !== "HEAD" && rest.body == null ? {} : undefined;
    const token = opts.token?.get();
    const res = await opts.fetch(opts.base + path, {
      ...rest,
      headers: {
        ...opts.headers,
        [LANG_HEADER]: getLang(),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        // Changes say which device made them: the server tells the account's other devices (sync).
        ...(method !== "GET" && method !== "HEAD" ? { "x-musikava-device": deviceId() } : {}),
        ...(rest.headers as Record<string, string> | undefined),
      },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
    if (res.status === 204) return undefined as T;
    const body = await res.json().catch((e) => {
      // Cancelled while the answer was arriving: the caller gave up, it must not get an empty answer instead.
      if (rest.signal?.aborted) throw e;
      return {};
    });
    if (!res.ok) {
      if (body.code === "auth_required" || body.code === "password_change_required") authEvents.listener?.(body.code);
      throw new ApiError(res.status, body.error ?? getT().player.httpError(res.status), body.code, typeof body.error === "string");
    }
    return body as T;
  }

  /** Apps ask for a token instead of a cookie, and keep it. */
  async function login(username: string, password: string): Promise<{ user: AuthUser }> {
    const r = await request<{ user: AuthUser; token?: string }>("/api/auth/login", {
      method: "POST",
      json: opts.token ? { username, password, client: "app" } : { username, password },
    });
    if (opts.token && r.token) opts.token.set(r.token);
    return { user: r.user };
  }

  const api: MusikavaApi = {
    search: (q: string, type: "song" | "video", signal?: AbortSignal) =>
      request<{ tracks: Track[] }>(`/api/search?q=${encodeURIComponent(q)}&type=${type}`, { signal }).then((r) => r.tracks),
    suggest: (q: string, signal?: AbortSignal) =>
      request<{ suggestions: string[] }>(`/api/suggest?q=${encodeURIComponent(q)}`, { signal }).then((r) => r.suggestions),
    radio: (id: string) => request<{ tracks: Track[] }>(`/api/radio/${id}`).then((r) => r.tracks),
    genres: () => request<{ genres: Genre[] }>("/api/genres").then((r) => r.genres),
    moods: () => request<{ moods: Genre[] }>("/api/moods").then((r) => r.moods),
    // An error isn't "off": the app asks again later (lib/genres.ts).
    lastfm: () => request<{ enabled: boolean; own?: boolean }>("/api/lastfm"),
    genresOfArtists: (names: string[]) =>
      request<{ tags: Record<string, GenreTag[]>; pending: string[] }>("/api/genres/artists", { method: "POST", json: { names } }),
    popularTags: () => request<{ tags: string[] }>("/api/tags/popular").then((r) => r.tags),
    tagArtists: (tag: string, signal?: AbortSignal) =>
      request<{ artists: ArtistCard[] }>(`/api/tags/${encodeURIComponent(tag)}/artists`, { signal }).then((r) => r.artists),
    tagSongs: (tag: string, signal?: AbortSignal) =>
      request<{ tracks: Track[] }>(`/api/tags/${encodeURIComponent(tag)}/songs`, { signal }).then((r) => r.tracks),
    tagAlbums: (tag: string, signal?: AbortSignal) =>
      request<{ albums: AlbumCard[] }>(`/api/tags/${encodeURIComponent(tag)}/albums`, { signal }).then((r) => r.albums),
    genreRadio: (from: string, to?: string | null, mode?: RadioMode) =>
      request<GenreRadio>(
        `/api/genre-radio?from=${encodeURIComponent(from)}${to ? `&to=${encodeURIComponent(to)}` : ""}${mode === "mix" ? "&mode=mix" : ""}`,
      ),
    allGenres: () => request<{ genres: AnyGenre[] }>("/api/genres/all").then((r) => r.genres),
    matchGenre: (given: { id?: string; tag?: string }) =>
      request<AnyGenre>(`/api/genres/match?${given.id ? `id=${encodeURIComponent(given.id)}` : `tag=${encodeURIComponent(given.tag ?? "")}`}`),
    home: (signal?: AbortSignal) => request<HomeFeed>("/api/home", { signal }),
    discoverMore: (link: MoreLink, signal?: AbortSignal) =>
      request<HomeSection>(`/api/discover/more?${new URLSearchParams({ browseId: link.browseId, ...(link.params ? { params: link.params } : {}) })}`, { signal }),
    weeklyMix: (signal?: AbortSignal) => request<{ mix: HomeSection | null }>("/api/weekly-mix", { signal }).then((r) => r.mix),
    dailyMixes: (signal?: AbortSignal) => request<{ mixes: DailyMixSection[] }>("/api/daily-mixes", { signal }).then((r) => r.mixes),
    yourArtists: (signal?: AbortSignal) => request<{ tracks: Track[] }>("/api/your-artists", { signal }).then((r) => r.tracks),
    genre: (id: string, signal?: AbortSignal) => request<GenrePage>(`/api/genres/${encodeURIComponent(id)}`, { signal }),
    genreArtists: (id: string, offset: number) =>
      request<{ artists: GenreArtist[]; hasMore: boolean }>(`/api/genres/${encodeURIComponent(id)}/artists?offset=${offset}`),
    artist: (id: string, signal?: AbortSignal) => request<ArtistPage>(`/api/artists/${encodeURIComponent(id)}`, { signal }),
    artistVideos: (id: string, kind: "videos" | "live", more?: string, signal?: AbortSignal) =>
      request<{ tracks: Track[]; more?: string }>(
        `/api/artists/${encodeURIComponent(id)}/videos?${new URLSearchParams(more ? { kind, more } : { kind })}`,
        { signal },
      ),
    album: (id: string, signal?: AbortSignal) => request<AlbumPage>(`/api/albums/${encodeURIComponent(id)}`, { signal }),
    searchAlbums: (q: string, signal?: AbortSignal) =>
      request<{ albums: AlbumCard[] }>(`/api/search/albums?q=${encodeURIComponent(q)}`, { signal }).then((r) => r.albums),
    searchPlaylists: (q: string, signal?: AbortSignal) =>
      request<{ playlists: PlaylistCard[] }>(`/api/search/playlists?q=${encodeURIComponent(q)}`, { signal }).then((r) => r.playlists),
    ytPlaylist: (id: string, signal?: AbortSignal) => request<YtPlaylistPage>(`/api/yt-playlists/${encodeURIComponent(id)}`, { signal }),
    mix: async (id: string, signal?: AbortSignal) => (await request<{ tracks: Track[] }>(`/api/mix/${encodeURIComponent(id)}`, { signal })).tracks,
    searchPodcasts: (q: string, more?: string, signal?: AbortSignal) =>
      request<{ podcasts: PodcastCard[]; more?: string }>(`/api/podcasts/search?${new URLSearchParams(more ? { q, more } : { q })}`, { signal }),
    podcast: (id: string, more?: string, signal?: AbortSignal) =>
      request<PodcastPage>(`/api/podcasts/${encodeURIComponent(id)}${more ? `?more=${encodeURIComponent(more)}` : ""}`, { signal }),
    searchLive: (q: string, more?: string, signal?: AbortSignal) =>
      request<{ stations: Station[]; more?: string }>(`/api/live/search?${new URLSearchParams(more ? { q, more } : { q })}`, { signal }),
    searchArtists: (q: string, signal?: AbortSignal) =>
      request<{ artists: ArtistCard[] }>(`/api/search/artists?q=${encodeURIComponent(q)}`, { signal }).then((r) => r.artists),
    /** The music video matching a song, or null when YouTube has none. */
    videoFor: (t: Track) =>
      request<{ track: Track | null }>(
        `/api/video-for/${t.id}?${new URLSearchParams({ title: t.title, artist: t.artist, duration: String(t.duration || "") })}`,
      ).then((r) => r.track),
    lyrics: (t: Track, signal?: AbortSignal) =>
      request<{ lyrics: Lyrics | null }>(
        `/api/lyrics/${t.id}?${new URLSearchParams({
          title: t.title,
          artist: t.artist,
          album: t.album ?? "",
          duration: String(t.duration || ""),
        })}`,
        { signal },
      ).then((r) => r.lyrics),
    prepare: (id: string, signal?: AbortSignal) =>
      request<Prepared>(`/api/prepare/${id}`, {
        method: "POST",
        signal,
      }),
    loudness: (id: string) => request<{ loudnessDb: number | null }>(`/api/loudness/${id}`).then((r) => r.loudnessDb),
    videoQualities: (id: string) => request<{ qualities: number[]; max: number }>(`/api/video-qualities/${id}`),
    prepareVideo: (id: string, height: number, signal?: AbortSignal) =>
      request<{ ready: boolean; height?: number }>(`/api/prepare/${id}/video?h=${height}`, { method: "POST", signal }).then(
        (r) => r.height || height, // an older server doesn't say: the one asked for
      ),
    prefetchAudio: (id: string) => request<{ queued: boolean }>(`/api/prefetch/${id}/audio`, { method: "POST" }).then(() => undefined),
    warmAudio: (id: string) => request<{ queued: boolean }>(`/api/warm/${id}/audio`, { method: "POST" }).then(() => undefined),

    library: () => request<Library>("/api/library"),
    addFavorite: (t: Track) => request<{ favorites: Track[] }>(`/api/favorites/${t.id}`, { method: "PUT", json: t }),
    addFavorites: (tracks: Track[]) => request<{ favorites: Track[] }>("/api/favorites", { method: "POST", json: { tracks } }),
    removeFavorite: (id: string) => request<{ favorites: Track[] }>(`/api/favorites/${id}`, { method: "DELETE" }),
    pushHistory: (t: Track, at?: number) =>
      request<{ history: Track[] }>(at ? `/api/history?at=${Math.round(at)}` : "/api/history", { method: "POST", json: t }),
    plays: (artistId?: string, name?: string, signal?: AbortSignal) =>
      request<{ plays: PlayEntry[] }>(
        artistId ? `/api/plays?artist=${artistId}&name=${encodeURIComponent(name ?? "")}` : "/api/plays",
        { signal },
      ).then((r) => r.plays),
    topPlays: (range: TopRange, limit = 5, signal?: AbortSignal) =>
      request<{ plays: PlayEntry[]; first: number | null }>(
        typeof range === "object"
          ? `/api/profile/top?since=${Math.round(range.since)}&limit=${limit}`
          : `/api/profile/top?range=${range}&limit=${limit}`,
        { signal },
      ),
    playLog: (since: number, until: number, signal?: AbortSignal) =>
      request<PlayLog>(`/api/profile/log?since=${Math.round(since)}&until=${Math.round(until)}`, { signal }),
    profileSettings: (signal?: AbortSignal) => request<ProfileSettings>("/api/profile/settings", { signal }),
    setProfileSettings: (patch: Partial<ProfileSettings>) => request<ProfileSettings>("/api/profile/settings", { method: "PUT", json: patch }),
    appUpdates: (signal?: AbortSignal) => request<AppFiles>("/api/app/updates", { signal }),
    checkAppUpdates: (start: boolean) => request<{ checking: boolean }>("/api/app/updates/check", start ? { method: "POST" } : {}),
    appUpdateUrl: (platform: AppPlatform) =>
      request<{ path: string }>(`/api/app/updates/${platform}/link`, { method: "POST" }).then((r) => `${opts.base}${r.path}`),
    files: {
      list: (signal?: AbortSignal) =>
        request<{ files: ServerFile[] }>("/api/files", { signal }).then(
          (r) => r.files,
          (e) => {
            // Off on this server, or a server from before them.
            if (e instanceof ApiError && e.status === 404) return null;
            throw e;
          },
        ),
      upload: async (name: string, source: UploadSource, progress?: (done: number) => void) => {
        const { id } = await request<{ id: string }>("/api/files/uploads", { method: "POST", json: { name } });
        for (let at = 0; at < source.size; ) {
          const piece = await source.read(at, PIECE);
          const body = opts.textBodies ? await base64Of(piece) : piece;
          const type = opts.textBodies ? "application/x-musikava-base64" : "application/octet-stream";
          // A piece cut off leaves the server where it was: tried again from the same place, twice.
          for (let tries = 1; ; tries++) {
            try {
              at = (await request<{ size: number }>(`/api/files/uploads/${id}?at=${at}`, { method: "PUT", body, headers: { "content-type": type } })).size;
              break;
            } catch (err) {
              if (tries >= 3 || (err instanceof ApiError && err.status < 500)) throw err;
            }
          }
          progress?.(at / source.size);
        }
        return (await request<{ file: ServerFile }>(`/api/files/uploads/${id}/done`, { method: "POST", json: { name } })).file;
      },
      edit: (id: string, edits: FileEdits) =>
        request<{ file: ServerFile }>(`/api/files/${id.slice(4)}`, { method: "PATCH", json: edits }).then((r) => r.file),
      setCover: (id: string, image: string | null) =>
        request<{ file: ServerFile }>(`/api/files/${id.slice(4)}/cover`, { method: "PUT", json: { image } }).then((r) => r.file),
      remove: (id: string) => request<void>(`/api/files/${id.slice(4)}`, { method: "DELETE" }),
      save: (track: Track) => request<{ file: ServerFile }>("/api/files/save", { method: "POST", json: { track } }).then((r) => r.file),
      coverUrl: (id: string) => `${opts.base}/api/files/${id.slice(4)}/cover`,
    },
    // An older server doesn't say: as if it does.
    reachesYoutube: () => request<{ youtube?: boolean }>("/api/health").then((r) => r.youtube !== false),
    profileImage: (signal?: AbortSignal) => request<{ image: string | null }>("/api/profile/image", { signal }).then((r) => r.image),
    setProfileImage: (image: string | null) =>
      request<{ image: string | null }>("/api/profile/image", { method: "PUT", json: { image } }).then((r) => r.image),
    removeFromHistory: (id: string) => request<{ history: Track[] }>(`/api/history/${id}`, { method: "DELETE" }),
    forget: (id: string) => request<{ history: Track[] }>(`/api/plays/${id}`, { method: "DELETE" }),
    discover: (signal?: AbortSignal) => request<Discover>("/api/profile/discover", { signal }),
    saveArtist: (a: SavedArtist) => request<{ artists: SavedArtist[] }>(`/api/library/artists/${a.id}`, { method: "PUT", json: a }),
    removeArtist: (id: string) => request<{ artists: SavedArtist[] }>(`/api/library/artists/${id}`, { method: "DELETE" }),
    saveAlbum: (a: SavedAlbum) => request<{ albums: SavedAlbum[] }>(`/api/library/albums/${a.id}`, { method: "PUT", json: a }),
    removeAlbum: (id: string) => request<{ albums: SavedAlbum[] }>(`/api/library/albums/${id}`, { method: "DELETE" }),
    saveYtPlaylist: (p: SavedYtPlaylist) =>
      request<{ ytPlaylists: SavedYtPlaylist[] }>(`/api/library/yt-playlists/${p.id}`, { method: "PUT", json: p }),
    removeYtPlaylist: (id: string) => request<{ ytPlaylists: SavedYtPlaylist[] }>(`/api/library/yt-playlists/${id}`, { method: "DELETE" }),
    createPlaylist: (name: string, tracks: Track[] = []) =>
      request<Playlist>("/api/playlists", { method: "POST", json: { name, tracks } }),
    renamePlaylist: (id: string, name: string) => request<Playlist>(`/api/playlists/${id}`, { method: "PATCH", json: { name } }),
    deletePlaylist: (id: string) => request<void>(`/api/playlists/${id}`, { method: "DELETE" }),
    addToPlaylist: (id: string, t: Track | Track[]) =>
      request<Playlist>(`/api/playlists/${id}/tracks`, { method: "POST", json: Array.isArray(t) ? { tracks: t } : t }),
    removeFromPlaylist: (id: string, trackId: string) =>
      request<Playlist>(`/api/playlists/${id}/tracks/${trackId}`, { method: "DELETE" }),
    reorderPlaylist: (id: string, ids: string[]) => request<Playlist>(`/api/playlists/${id}/order`, { method: "PUT", json: { ids } }),
    createRadioPlaylist: (name: string, seed: string, tracks: Track[]) =>
      request<Playlist>("/api/playlists/radio", { method: "POST", json: { name, seed, tracks } }),
    updateRadioPlaylist: (id: string, patch: RadioPatch) => request<Playlist>(`/api/playlists/${id}/radio`, { method: "PATCH", json: patch }),
    saveRadioPlaylist: (id: string) => request<Playlist>(`/api/playlists/${id}/save`, { method: "POST" }),

    recent: (signal?: AbortSignal) => request<{ recent: RecentItem[] }>("/api/recent", { signal }).then((r) => r.recent),
    pushRecent: (item: RecentInput) => request<{ recent: RecentItem[] }>("/api/recent", { method: "POST", json: item }).then((r) => r.recent),
    removeRecent: (kind: RecentKind, id: string) =>
      request<{ recent: RecentItem[] }>(`/api/recent/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => r.recent),
    clearRecent: () => request<{ recent: RecentItem[] }>("/api/recent", { method: "DELETE" }).then((r) => r.recent),

    importLibrary: (backup: unknown, mode: "merge" | "replace") =>
      request<ImportResult>("/api/library/import", { method: "POST", json: { backup, mode } }),

    system: () => request<SystemInfo>("/api/system"),
    updateYtdlp: (channel: Channel) => request<SystemJob>("/api/system/ytdlp", { method: "POST", json: { channel } }),

    // An older server has no accounts: its 404 means "off".
    authStatus: () =>
      request<AuthStatus>("/api/auth/status").catch((e) => {
        if (e instanceof ApiError && e.status === 404) return { enabled: false, setup: false, user: null };
        throw e;
      }),
    setup: async (username: string, password: string, code: string) => {
      const r = await request<{ user: AuthUser }>("/api/auth/setup", { method: "POST", json: { username, password, code } });
      // The setup answers with a cookie; an app signs in again for its token.
      if (opts.token) await login(username, password);
      return r;
    },
    login,
    logout: async () => {
      try {
        await request<void>("/api/auth/logout", { method: "POST" });
      } finally {
        opts.token?.set(null);
      }
    },
    changePassword: (current: string, password: string) =>
      request<{ user: AuthUser }>("/api/auth/password", { method: "POST", json: { current, password } }),
    users: () => request<{ users: UserInfo[] }>("/api/users").then((r) => r.users),
    createUser: (username: string, role: "admin" | "user") =>
      request<{ user: AuthUser; password: string }>("/api/users", { method: "POST", json: { username, role } }),
    setUserRole: (id: number, role: "admin" | "user") => request<{ user: AuthUser }>(`/api/users/${id}`, { method: "PATCH", json: { role } }),
    resetUserPassword: (id: number) => request<{ password: string }>(`/api/users/${id}/password`, { method: "POST" }),
    deleteUser: (id: number) => request<void>(`/api/users/${id}`, { method: "DELETE" }),
    serverLogs: () => request<{ lines: string[] }>("/api/logs").then((r) => r.lines),

  };

  /** The server's stream proxy for a track. */
  /** `height`: the video's quality line (360 is the ready-made SD stream). */
  const streamPath = (id: string, kind: "audio" | "video" | "live", height: number) =>
    kind === "video" ? `/api/stream/${id}/video?h=${height}` : `/api/stream/${id}/${kind}`;

  /** Media elements hide the HTTP error body; fetch it to show the real reason. */
  async function explain(url: string): Promise<{ message: string; code?: ErrorCode }> {
    const t = getT();
    try {
      const res = await opts.fetch(url, { headers: { ...opts.headers, Range: "bytes=0-0", [LANG_HEADER]: getLang() } });
      if (res.ok) return { message: t.player.browserCantPlay };
      const body = await res.json().catch(() => ({}));
      if (body.code === "auth_required" || body.code === "password_change_required") authEvents.listener?.(body.code);
      return { message: body.error ?? t.player.httpError(res.status), code: body.code };
    } catch {
      return { message: t.player.serverDown };
    }
  }

  return { api, request, streamPath, explain };
}
