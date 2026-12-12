import type { AlbumCard, AlbumPage, AnyGenre, ArtistCard, DailyMixSection, ArtistPage, Discover, Genre, GenreArtist, GenrePage, GenreRadio, GenreTag, HomeFeed, HomeSection, Library, MoreLink, PlayEntry, Playlist, PlaylistCard, PodcastCard, PodcastPage, Station, RadioMode, RadioPatch, RecentInput, RecentItem, RecentKind, SavedAlbum, SavedArtist, SavedYtPlaylist, Track, YtPlaylistPage } from "./types";
import type { FileTags } from "./tags";

/**
 * What the app needs from a backend. The web app and the desktop app talk to the Musikava server over HTTP
 * (lib/api.ts); the Android app does the same work on the phone (native/api.ts). The build picks one.
 */

export type ErrorCode = "tool_missing" | "maybe_outdated" | "bot_check" | "auth_required" | "password_change_required";

export type Role = "admin" | "user";

export interface AuthUser {
  id: number;
  username: string;
  role: Role;
  /** The first admin: other admins can't demote, reset or delete them. */
  owner: boolean;
  mustChangePassword: boolean;
}

/** Accounts on this server: off (everyone shares one library), or on, maybe still waiting for the admin. */
export interface AuthStatus {
  enabled: boolean;
  /** No password set yet: the first visit creates the admin. */
  setup: boolean;
  user: AuthUser | null;
  /** The server's default language (MUSIKAVA_LANG), for devices that haven't picked one. */
  lang?: string;
}

export interface UserInfo extends AuthUser {
  createdAt: number;
  lastSeen: number | null;
}

/**
 * Told when the server says the session ended or a new password is due, wherever that happens (lib/api.ts calls
 * it, the auth store listens). Here so that both backends share it.
 */
export const authEvents: { listener: ((code: "auth_required" | "password_change_required") => void) | null } = { listener: null };

/**
 * The Android app connected to a server: whether the server answers. While it doesn't, the app goes on from the
 * phone with a copy of the account's library, and queues what changes (native/offline.ts).
 */
export interface ServerLink {
  online: boolean;
  /** Since when the server hasn't answered (ms), while offline. */
  since: number | null;
  /** Changes waiting for the server. */
  pending: number;
  subscribe(fn: () => void): () => void;
  /** Try the server now; true once it answers. manual: asked by a button, so the result is always said. */
  retry(manual?: boolean): Promise<boolean>;
  /** Connected: is the server still there? If not, the app goes on from the phone (false). */
  check(): Promise<boolean>;
}

/**
 * Every play in a period: rows are [index into tracks, when (ms), how many, 1 if restored from a backup (dated only
 * by its last play)]. dated: false on the phone on its own, which keeps only totals (one row per track).
 */
export interface PlayLog {
  tracks: Track[];
  rows: [number, number, number, number][];
  first: number | null;
  dated: boolean;
}

/** The profile's period: the last 3 months, all time, or since a time (ms). */
export type TopRange = "3m" | "all" | { since: number };

/** Settings > Android Auto (the Android app only). */
export interface CarSettings {
  kind: "androidAuto" | "carPlay";
  /**
   * What happened with the car lately; on Android, what lets the app open itself from the car: "display over other
   * apps" (background), no battery limits (battery).
   */
  info(): Promise<{ background?: boolean; battery?: boolean; xiaomi?: boolean; log: string[] }>;
  /** The system page where Android allows one of those. */
  openSettings?(which: "background" | "battery"): Promise<void>;
  /** Sends the car's log through the share sheet. */
  shareLog(text: string): Promise<void>;
}

/** An audio file in the downloads folder: the app's own downloads and anything the person put there. */
export interface DeviceFile {
  /** Where the platform opens it (an Android content:// document). */
  uri: string;
  /** Relative to the folder picked: "Musikava/Artist/Album/01 - Title.m4a". */
  path: string;
  name: string;
  size: number;
  mime: string;
  modified: number;
}

/** A downloaded file, as written. */
export interface SavedFile {
  uri: string;
  path: string;
  bytes: number;
  mime: string;
}

/**
 * Downloads for offline listening, kept in a folder the person picks (the Android app: on the phone or on its SD
 * card; the desktop app: any folder; the iPhone app: its own folder in the Files app). The app's stores/downloads.ts
 * decides what goes where; this only moves the files.
 */
export interface DownloadsBackend {
  /**
   * Whether the person picks the folders (Android, the desktop app). false on the iPhone: one folder, the app's own
   * in the Files app, where pickFolder answers at once.
   */
  folderPicker?: boolean;
  /**
   * The system's folder picker: null when cancelled. The folder stays usable after restarts. `base`: the folder
   * inside it the downloads go to ("" for the folder itself), when the platform decides it.
   */
  pickFolder(): Promise<{ tree: string; name: string; base?: string } | null>;
  /** Whether the folder can still be written to (an SD card swapped, the access taken back). */
  canWrite(tree: string): Promise<boolean>;
  /** Free space where the folder is, in bytes; null when it can't be told. `probe`: a file in it to ask about. */
  freeBytes(tree: string, probe: string): Promise<number | null>;
  /**
   * Where a track's audio is fetched from: the server's stream when connected to one, YouTube's otherwise. `other`:
   * the other way, after the first stayed too slow (YouTube's own link from the phone instead of the server's).
   */
  source(id: string, other?: boolean): Promise<{ url: string; headers: Record<string, string> }>;
  /**
   * Downloads `url` into `dir`/`name` (the extension is added from its type), in pieces. Fails with the code "slow"
   * when the source stays too slow, unless `patient` (then it goes on at whatever speed it gets).
   */
  download(
    job: {
      id: string;
      tree: string;
      dir: string;
      name: string;
      url: string;
      headers: Record<string, string>;
      patient?: boolean;
      /** What the page needs to record it should it finish while the page is gone (handsOver). */
      meta?: string;
    },
    onProgress: (bytes: number, total: number) => void,
  ): Promise<SavedFile>;
  cancel(id: string): Promise<void>;
  /** A file (by its uri, or its path when that's unknown), and its folders up to `keep` once empty. */
  remove(job: { tree: string; uri: string; path: string; dir: string; keep: string }): Promise<void>;
  writeText(tree: string, path: string, text: string): Promise<void>;
  readText(tree: string, path: string): Promise<string | null>;
  /** Every audio file in the folder, the app's and the person's own. */
  list(tree: string): Promise<DeviceFile[]>;
  /** A notification that keeps the downloads going with the app in the background. */
  keepAwake(on: boolean, text: string): Promise<void>;
  /** What the player plays a file from. */
  playUrl(uri: string, name: string): string;
  /**
   * The platform downloads on its own once handed a job (the iPhone: iOS's background transfers, which go on with the
   * app in the background or closed). Several are handed at once; each answers whenever it's done.
   */
  handsOver?: boolean;
  /**
   * Downloads the platform finished for a page that wasn't there to wait for them (the app was closed meanwhile), with
   * the `meta` they were handed with. Told again at every start until `recorded`.
   */
  onFinished?(handler: (saved: SavedFile & { id: string }, meta: string) => void): void;
  /** The index on disk has this download: the platform can forget it finished it. */
  recorded?(id: string): void;
  /**
   * Where the settings (the folders, the space) are kept, when this page's own storage isn't the right place: the
   * desktop app's page for this computer and a server's page have different origins, the folders are the same.
   */
  settings?: { read(): string | null; write(json: string): void };
}

export class ApiError extends Error {
  /**
   * `fromServer`: Musikava itself answered (a JSON error). False when something in between did: a reverse proxy
   * answering 404 or 502 while the server restarts, a captive portal, a VPN's error page.
   */
  constructor(public status: number, message: string, public code?: ErrorCode, public fromServer = false) {
    super(message);
  }
}

export type Channel = "stable" | "nightly";

export interface ImportResult {
  playlistsAdded: number;
  playlistsMerged: number;
  tracksAdded: number;
  favoritesAdded: number;
  /** Missing when talking to an older server. */
  artistsAdded?: number;
  albumsAdded?: number;
  ytPlaylistsAdded?: number;
  playsAdded?: number;
}

export interface SystemJob {
  kind: "update" | "install";
  channel: Channel;
  status: "running" | "done" | "error";
  startedAt: number;
  finishedAt?: number;
  from: string | null;
  to: string | null;
  message: string;
  log: string[];
}

export interface SystemInfo {
  ytdlp: {
    path: string | null;
    version: string | null;
    channel: Channel;
    latest: Record<Channel, string | null>;
    updateAvailable: boolean;
  };
  deno: string | null;
  ffmpeg: string | null;
  canInstall: boolean;
  job: SystemJob | null;
}

export interface Prepared {
  id: string;
  title: string;
  duration: number;
  hasSdVideo: boolean;
}

/** One line of lyrics, with the second of the track it starts on (0 for every line when unsynced). */
export interface LyricLine {
  time: number;
  text: string;
}

export interface Lyrics {
  /** Each line carries its own time, so the app can highlight the line being sung. */
  synced: boolean;
  /** No singing by design: the app says so instead of "not found". */
  instrumental: boolean;
  lines: LyricLine[];
  sourceDuration: number | null;
  source: string;
}

/**
 * The operating system's media controls (notification, lock screen, headphone buttons) when the browser's
 * Media Session can't reach them: the Android app. Absent elsewhere.
 */
export interface SystemMedia {
  /** duration: the track's own (seconds), so the car and lock screen show the progress bar at once. */
  setTrack(track: { title: string; artist: string; album: string; artwork: string; duration?: number }): void;
  setState(state: { playing: boolean; position: number; duration: number }): void;
  /** "otherAudioEnded": another app that took the sound is done with it (see watchOtherAudio). */
  onAction(
    handler: (action: "play" | "pause" | "next" | "previous" | "seek" | "otherAudioEnded", position?: number) => void,
  ): void;
  /**
   * Android: the music was stopped by another app taking the sound (a video with sound on Instagram or Facebook).
   * With on, the phone says "otherAudioEnded" once that app goes quiet, so the music can go on; off stops waiting.
   * iOS does this on its own (the audio session's interruption ends), so it has none.
   */
  watchOtherAudio?(on: boolean): void;
  /** Android: a video playing in the page or not, so leaving the app keeps it on in a small window. */
  setVideo?(on: boolean): void;
  /** The phone showing the app in a car (Android Auto, CarPlay) or not: now, and at each change. */
  onCarConnection?(fn: (connected: boolean) => void): void;
}

/**
 * The Android app: where its library and music come from. "device": the phone itself (YouTube straight from the
 * phone, the library in the app's storage). "server": a Musikava server, with an account; every request goes there.
 */
export interface Connection {
  mode: "device" | "server";
  /** The server's address (kept when switching back to the phone, to reconnect easily). */
  url: string;
  /** Checks that a Musikava server answers at the address, then switches to it (the app restarts). */
  connect(url: string): Promise<void>;
  /** Back to the phone's own library (signs out of the server; the app restarts). */
  useDevice(): Promise<void>;
  /** The phone's own library, merged into the account on the server (like importing a backup). */
  uploadLocalLibrary(): Promise<ImportResult>;
}

export type { FileEdits, ServerFile } from "../../../server/src/serverFiles";
import type { FileEdits, ServerFile } from "../../../server/src/serverFiles";

/** The server's music files. `list` answers null when the server has them off. */
/** A file to upload, read a piece at a time (a big file never whole in memory). */
export interface UploadSource {
  size: number;
  read(at: number, n: number): Promise<Blob>;
}

export interface ServerFilesApi {
  list(signal?: AbortSignal): Promise<ServerFile[] | null>;
  /** Sent in pieces; `progress` gets the share sent so far (0 to 1). */
  upload(name: string, source: UploadSource, progress?: (done: number) => void): Promise<ServerFile>;
  edit(id: string, edits: FileEdits): Promise<ServerFile>;
  setCover(id: string, image: string | null): Promise<ServerFile>;
  remove(id: string): Promise<void>;
  /** A YouTube track kept on the server. */
  save(track: Track): Promise<ServerFile>;
  /** Its picture's address ("srv:..."), for an <img>: no session needed. */
  coverUrl(id: string): string;
}

export interface MusikavaApi {
  search(q: string, type: "song" | "video", signal?: AbortSignal): Promise<Track[]>;
  suggest(q: string, signal?: AbortSignal): Promise<string[]>;
  radio(id: string): Promise<Track[]>;
  genres(): Promise<Genre[]>;
  /** YouTube Music's moods (they open like genres). Missing from older servers. */
  moods(): Promise<Genre[]>;
  /** Discover on Home: YouTube Music's picks, the same for everyone. */
  home(signal?: AbortSignal): Promise<HomeFeed>;
  /** A Discover shelf's "See all": its YouTube Music page in full. */
  discoverMore(link: MoreLink, signal?: AbortSignal): Promise<HomeSection>;
  /**
   * Genres from Last.fm: on when there's a key, the server's (MUSIKAVA_LASTFM_KEY) or, where the app is its own server
   * (the desktop app on this computer, the phone on its own), the one set in Settings (`own`).
   */
  /** Genres on (always, MusicBrainz and ListenBrainz needing no key), `own`: a key set in Settings, `lastfm`: Last.fm answering (its key works). */
  lastfm(): Promise<{ enabled: boolean; own?: boolean; lastfm?: boolean }>;
  /**
   * Only where the app is its own server: sets the Last.fm API key (checked with Last.fm first; it throws if Last.fm
   * doesn't take it), or removes it with null. Absent elsewhere: a server's key is in its environment.
   */
  setLastfmKey?(key: string | null): Promise<{ enabled: boolean }>;
  /** The genres of these artists; `pending`: still being looked up, ask again in a moment. */
  genresOfArtists(names: string[]): Promise<{ tags: Record<string, GenreTag[]>; pending: string[] }>;
  /** Last.fm's most used genres. */
  popularTags(): Promise<string[]>;
  tagArtists(tag: string, signal?: AbortSignal): Promise<ArtistCard[]>;
  tagSongs(tag: string, signal?: AbortSignal): Promise<Track[]>;
  tagAlbums(tag: string, signal?: AbortSignal): Promise<AlbumCard[]>;
  /** A radio in a genre, or from `from` to `to` (`mix`: songs to mix in for more of `to`). */
  genreRadio(from: string, to?: string | null, mode?: RadioMode): Promise<GenreRadio>;
  /** YouTube Music's genres and Last.fm's, one list. */
  allGenres(): Promise<AnyGenre[]>;
  /** A genre's other half: a YouTube Music genre's tag, or a tag's YouTube Music genre. */
  matchGenre(given: { id?: string; tag?: string }): Promise<AnyGenre>;
  /** This person's Weekly Mix, from their library and recent plays; null with nothing to start from. */
  weeklyMix(signal?: AbortSignal): Promise<HomeSection | null>;
  /** This person's Daily Mixes of the day: one per kind of music they play (none with nothing played yet). */
  dailyMixes(signal?: AbortSignal): Promise<DailyMixSection[]>;
  /** Discover your artists: today's mix, the same on every device (server/src/yourArtists.ts). */
  yourArtists(signal?: AbortSignal): Promise<Track[]>;
  genre(id: string, signal?: AbortSignal): Promise<GenrePage>;
  genreArtists(id: string, offset: number): Promise<{ artists: GenreArtist[]; hasMore: boolean }>;
  artist(id: string, signal?: AbortSignal): Promise<ArtistPage>;
  /** An artist's videos (or live performances) in full, a page at a time; with `more`, the next ones. */
  artistVideos(id: string, kind: "videos" | "live", more?: string, signal?: AbortSignal): Promise<{ tracks: Track[]; more?: string }>;
  album(id: string, signal?: AbortSignal): Promise<AlbumPage>;
  searchAlbums(q: string, signal?: AbortSignal): Promise<AlbumCard[]>;
  searchArtists(q: string, signal?: AbortSignal): Promise<ArtistCard[]>;
  searchPlaylists(q: string, signal?: AbortSignal): Promise<PlaylistCard[]>;
  ytPlaylist(id: string, signal?: AbortSignal): Promise<YtPlaylistPage>;
  /** An artist's mix (ArtistPage.mix): its tracks. */
  mix(id: string, signal?: AbortSignal): Promise<Track[]>;
  /** Shows matching a search; with `more`, the next ones. */
  searchPodcasts(q: string, more?: string, signal?: AbortSignal): Promise<{ podcasts: PodcastCard[]; more?: string }>;
  /** A show and its newest episodes; with `more`, the next (older) ones. */
  podcast(id: string, more?: string, signal?: AbortSignal): Promise<PodcastPage>;
  /** Streams live now (24/7 radios) matching a search; with `more`, the next ones. */
  searchLive(q: string, more?: string, signal?: AbortSignal): Promise<{ stations: Station[]; more?: string }>;
  /** The music video matching a song, or null when YouTube has none. */
  videoFor(t: Track): Promise<Track | null>;
  /** The track's lyrics (timed when the source has them timed), or null when there are none. */
  lyrics(t: Track, signal?: AbortSignal): Promise<Lyrics | null>;
  prepare(id: string, signal?: AbortSignal): Promise<Prepared>;
  /** How much louder than YouTube's reference a track is (dB, positive: louder), or null when unknown. */
  loudness(id: string): Promise<number | null>;
  /** The video qualities a track comes in on the server (quality lines, e.g. 720), and the server's limit. */
  videoQualities(id: string): Promise<{ qualities: number[]; max: number }>;
  /**
   * Downloads a video ahead on the server in a quality: resolves when it's ready to play, with the quality it really
   * has (the nearest under the one asked for, when the video doesn't have that). `signal`: no longer wanted.
   */
  prepareVideo(id: string, height: number, signal?: AbortSignal): Promise<number>;
  /** Fetches a track's audio ahead (into the server's cache; on the phone alone, its stream resolved): returns at once. */
  prefetchAudio(id: string): Promise<void>;
  /**
   * A track about to be played (a finger on its row): resolved ahead, and on a server its first bytes fetched into
   * memory, so the tap starts it at once. Returns at once.
   */
  warmAudio(id: string): Promise<void>;

  library(): Promise<Library>;
  addFavorite(t: Track): Promise<{ favorites: Track[] }>;
  addFavorites(tracks: Track[]): Promise<{ favorites: Track[] }>;
  removeFavorite(id: string): Promise<{ favorites: Track[] }>;
  /** `at`: when it was played (ms), for a play sent later; otherwise now. */
  pushHistory(t: Track, at?: number): Promise<{ history: Track[] }>;
  /** One artist's tracks played here, most played first; without an artist, the whole play log. */
  plays(artistId?: string, name?: string, signal?: AbortSignal): Promise<PlayEntry[]>;
  /** The profile: the most played in the last 3 months, ever, or since a time; first: the oldest play on record. */
  topPlays(range: TopRange, limit?: number, signal?: AbortSignal): Promise<{ plays: PlayEntry[]; first: number | null }>;
  /** Your listening between two times (ms), for the statistics. */
  playLog(since: number, until: number, signal?: AbortSignal): Promise<PlayLog>;
  /** Settings that follow the account: the accent colour, the profile's default period. */
  /** The apps' latest builds the server keeps (Settings > Update the app); null where there's no server. */
  appUpdates(signal?: AbortSignal): Promise<AppFiles | null>;
  /** A link to that file the system's browser can open (signed: it has no session). */
  appUpdateUrl(platform: AppPlatform): Promise<string>;
  /** Only a server that keeps the builds: start a check now (start) or ask whether it's still going. */
  checkAppUpdates?(start: boolean): Promise<{ checking: boolean }>;
  profileSettings(signal?: AbortSignal): Promise<ProfileSettings>;
  setProfileSettings(patch: Partial<ProfileSettings>): Promise<ProfileSettings>;
  /** Music files on the server (server/src/serverFiles.ts): only a Musikava server has them, and only when set up. */
  files?: ServerFilesApi;
  /** The profile picture (a data: URL), or null for the default. */
  /** Whether the server reaches YouTube itself (it may be up with its internet down). Only where there is a server. */
  reachesYoutube?(): Promise<boolean>;
  profileImage(signal?: AbortSignal): Promise<string | null>;
  setProfileImage(image: string | null): Promise<string | null>;
  /** Off Recently played only. */
  removeFromHistory(id: string): Promise<{ history: Track[] }>;
  /** Damnatio memoriae: no trace left of the track's plays (history, statistics, suggestions). */
  forget(id: string): Promise<{ history: Track[] }>;
  /** The profile: artists to try, from the pages of the ones you play and follow. */
  discover(signal?: AbortSignal): Promise<Discover>;
  saveArtist(a: SavedArtist): Promise<{ artists: SavedArtist[] }>;
  removeArtist(id: string): Promise<{ artists: SavedArtist[] }>;
  saveAlbum(a: SavedAlbum): Promise<{ albums: SavedAlbum[] }>;
  removeAlbum(id: string): Promise<{ albums: SavedAlbum[] }>;
  saveYtPlaylist(p: SavedYtPlaylist): Promise<{ ytPlaylists: SavedYtPlaylist[] }>;
  removeYtPlaylist(id: string): Promise<{ ytPlaylists: SavedYtPlaylist[] }>;
  createPlaylist(name: string, tracks?: Track[]): Promise<Playlist>;
  renamePlaylist(id: string, name: string): Promise<Playlist>;
  deletePlaylist(id: string): Promise<void>;
  addToPlaylist(id: string, t: Track | Track[]): Promise<Playlist>;
  removeFromPlaylist(id: string, trackId: string): Promise<Playlist>;
  /** The playlist's tracks in this order (their ids). */
  reorderPlaylist(id: string, ids: string[]): Promise<Playlist>;
  /** The radio playlist for a radio just started (the tracks as queued): the unsaved one there was goes. */
  createRadioPlaylist(name: string, seed: string, tracks: Track[]): Promise<Playlist>;
  /** A radio playlist's kept tracks, or its regenerated ones. */
  updateRadioPlaylist(id: string, patch: RadioPatch): Promise<Playlist>;
  /** A radio playlist saved as a playlist like the others. */
  saveRadioPlaylist(id: string): Promise<Playlist>;
  importLibrary(backup: unknown, mode: "merge" | "replace"): Promise<ImportResult>;
  /** The Search page's "Recent" list, newest first. */
  recent(signal?: AbortSignal): Promise<RecentItem[]>;
  pushRecent(item: RecentInput): Promise<RecentItem[]>;
  removeRecent(kind: RecentKind, id: string): Promise<RecentItem[]>;
  clearRecent(): Promise<RecentItem[]>;

  system(): Promise<SystemInfo>;
  updateYtdlp(channel: Channel): Promise<SystemJob>;

  authStatus(): Promise<AuthStatus>;
  /** `code`: the setup code the server printed in its log when it started. */
  setup(username: string, password: string, code: string): Promise<{ user: AuthUser }>;
  login(username: string, password: string): Promise<{ user: AuthUser }>;
  logout(): Promise<void>;
  changePassword(current: string, password: string): Promise<{ user: AuthUser }>;
  users(): Promise<UserInfo[]>;
  /** The new account and its temporary password (shown once). */
  createUser(username: string, role: Role): Promise<{ user: AuthUser; password: string }>;
  setUserRole(id: number, role: Role): Promise<{ user: AuthUser }>;
  /** A new temporary password; the user's devices are signed out. */
  resetUserPassword(id: number): Promise<{ password: string }>;
  deleteUser(id: number): Promise<void>;
  /** The server's log lines of the last 24 hours (pino JSON). */
  serverLogs(): Promise<string[]>;
}

/** Settings that follow the account (lib/accountSettings.ts). */
export interface ProfileSettings {
  accent: string | null;
  profilePeriod: string | null;
  greetName?: string | null;
  lang?: string | null;
  /** Colours of one's own; null: never saved on any device. */
  savedColors?: string[] | null;
  /** What one wrote for files of one's own (stores/fileMeta), by their path; null: never edited on any device. */
  fileEdits?: Record<string, FileTags> | null;
  /** Covers picked for albums of one's own files (JPEG data URLs), by album; null: never picked. */
  fileCovers?: Record<string, string> | null;
  /** Files of one's own taken out of Musikava (not deleted), by path: when; null: never. */
  fileHidden?: Record<string, number> | null;
}

export type AppPlatform = "android" | "windows" | "windowsLite" | "linux" | "macArm64" | "macX64" | "ios";
export interface AppFile {
  name: string;
  size: number;
  date: number;
  tag: string;
  /** From a musikava-<version> tag; null for the community build. */
  version: string | null;
  /** A link to GitHub, when no server keeps the file (then opened as is). */
  url?: string;
}
export type AppFiles = Record<AppPlatform, AppFile | null>;
